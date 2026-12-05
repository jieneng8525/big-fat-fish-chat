import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion } from '../../services/chat/store.js'
import type { Session } from '../../services/chat/types.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import type { Message } from '../../services/chat/types.js'
import { consumeMessageJump, useMessageJump } from './messageJumpState.js'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
import styles from './MessageList.module.css'

/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({
  session,
  streaming,
  footer,
}: {
  session: Session
  streaming: boolean
  footer: React.ReactNode
}) => {
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id

  /*
   * 「跳到某条消息」的一次性请求，来自搜索结果或收藏项（见 messageJumpState）。
   * highlightId 是当前正在高亮的消息，两秒后自动清掉。
   *
   * ⚠ jump 不能在组件里订阅（不能写 useMessageJump(state => state)）：
   * 消费请求会改 store，订阅了就会重渲染，effect 依赖跳转对象变化又跑一遍，
   * 那时 jump 已清空，于是落到「滚到底部」分支，把刚跳到的位置冲掉。
   * 实测症状：highlighted=true 但 scrollTop 仍等于 maxScroll，目标在屏幕外。
   * 改为在 effect 内部 getState() 读取 —— 消费不触发渲染，就不会自我覆盖。
   */
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  /*
   * 只订阅 seq（序号），不订阅整个跳转对象。
   * 它的作用仅仅是「有新的跳转请求了就重跑 effect」——
   * 请求内容在 effect 里用 getState() 读。
   * 这样可以处理「在同一个会话里跳另一条」：那种情况 session.id 和
   * lastMessageId 都不变，只靠它们当依赖，effect 根本不会触发。
   */
  const jumpSeq = useMessageJump((state) => state.seq)

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }

    /*
     * 「跳到某条消息」优先于「滚到底部」。
     *
     * 这两个逻辑原来冲突：搜索结果点进来时 session.id 同时变化，
     * 下面会无条件 stickyRef = true 并滚到底，跳转刚滚到位又被拉回去
     * （用户反馈的就是「只能定位到会话底部」）。
     *
     * 用 getState() 读取而不用订阅，理由见上面 highlightId 那段注释：
     * 订阅了就会在消费时重渲染，effect 再跑一遍时 jump 已空，落到滚底分支，
     * 把刚跳好的位置冲掉。实测过这个症状。
     */
    const pending = useMessageJump.getState()
    if (pending.sessionId === session.id && pending.messageId && scroll) {
      const messageId = pending.messageId
      const jumpTo = () => {
        const target = contentRef.current?.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(messageId)}"]`
        )
        if (!target) {
          return false
        }
        stickyRef.current = false
        /*
         * 不用 scrollIntoView：它会连带滚动外层容器，移动端还会把整页
         * 顶位移掉。
         *
         * 也不用 target.offsetTop：offsetTop 的参照物是最近的「已定位」祖先，
         * 不是滚动容器本身。实测桌面布局下算出来差 48px，目标顶部被顶到
         * 可视区外面（targetTopInViewport = -48）。这里改成拿两者矩形之差
         * 累加到当前 scrollTop，与布局层级无关，两种断点下都对。
         */
        const delta = target.getBoundingClientRect().top - scroll.getBoundingClientRect().top
        scroll.scrollTop = Math.max(0, scroll.scrollTop + delta - 12)
        scrollTopRef.current = scroll.scrollTop

        setHighlightId(messageId)
        if (highlightTimer.current) {
          clearTimeout(highlightTimer.current)
        }
        highlightTimer.current = setTimeout(() => setHighlightId(null), 2000)
        consumeMessageJump()
        return true
      }

      // 目标可能还没渲染（切换会话后的头几帧）：短重试，期间绝不落到底部
      let tries = 0
      const attempt = () => {
        if (jumpTo()) {
          return
        }
        if (++tries < 30) {
          requestAnimationFrame(attempt)
        }
      }
      attempt()
      return
    }

    stickyRef.current = true
    scrollToBottom()
    // jumpSeq 只为「有新请求时重跑」而存在，消费时它不变，所以不会自我覆盖
  }, [session.id, lastMessageId, scrollToBottom, jumpSeq])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      if (streaming) {
        return
      }
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id, streaming]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, streaming)

  // 离开会话时清掉高亮计时器，避免对已卸载的组件 setState
  useEffect(
    () => () => {
      if (highlightTimer.current) {
        clearTimeout(highlightTimer.current)
      }
    },
    []
  )

  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {/*
              data-message-id 是「跳到这条消息」的锚点。
              MessageList 用 querySelector 找它，所以要包一层稳定的容器，
              不依赖组件内部 DOM 结构（内部改版不会让跳转失效）。
              锚点放在同一个位置上，用户消息和回答都能命中。
            */}
            {messages.map((message, index) => (
              <div
                key={message.id}
                data-message-id={message.id}
                className={
                  highlightId === message.id ? styles.jumpHighlight : undefined
                }
              >
                {message.role === 'user' ? (
                  <UserMessage
                    sessionId={session.id}
                    message={message}
                    retryUploadId={uploadRetryId}
                    isFirst={index === 0}
                    isLast={index === lastIndex || index === lastIndex - 1}
                    busy={streaming}
                    versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                    onSelectVersion={selectVersion}
                  />
                ) : (
                  <AssistantMessage
                    sessionId={session.id}
                    message={message}
                    isLast={index === lastIndex}
                    streaming={streaming && index === lastIndex}
                    busy={streaming}
                    versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                    onSelectVersion={selectVersion}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
        {footer}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
