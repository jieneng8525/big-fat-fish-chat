import { create } from 'zustand'

/**
 * 「跳到某条消息」的一次性请求。
 *
 * 为什么要有这个：搜索结果和收藏项都只知道 messageId，而真正能滚动的是
 * MessageList 里的滚动容器。两边不在同一棵子树里，只能靠一个共享状态相通。
 *
 * 为什么不用 window 事件：事件是「发出去就没了」，如果监听方此刻还没挂载
 * （比如会话正在切换、消息还在加载），这一跳就丢了。用 store 存住请求，
 * MessageList 挂载后自己能读出来，不会丢。
 *
 * seq 是单调递增的序号：同一个 messageId 连续点两次，也要能触发两次滚动，
 * 只比较 id 是看不出「又点了一次」的。
 */
type JumpState = {
  /** 目标会话 */
  sessionId: string | null
  /** 目标消息；为空表示只切会话、不定位 */
  messageId: string | null
  /** 每次请求自增，用来区分「同一个目标又点了一次」 */
  seq: number
}

const EMPTY: JumpState = { sessionId: null, messageId: null, seq: 0 }

export const useMessageJump = create<JumpState>(() => EMPTY)

/**
 * 请求跳到某条消息。
 *
 * 先清空再设置：如果在同一个会话里连点两条不同的搜索结果，
 * zustand 会认为对象变了、能正常通知；但连点「同一条」时对象内容相同，
 * 这里靠 seq 自增保证订阅方一定收到。
 */
export const requestMessageJump = (sessionId: string, messageId: string | null) => {
  useMessageJump.setState((state) => ({
    sessionId,
    messageId,
    seq: state.seq + 1,
  }))
}

/**
 * 消费掉当前请求。MessageList 滚动用完之后调用，
 * 避免之后无关的重新渲染又跳一次。
 *
 * ⚠ 必须保留 seq 不变，不能整体重置成 EMPTY(seq: 0)。
 * MessageList 靠 seq 变化来触发 effect；如果把 seq 改回去，
 * 消费这个动作本身又会让 seq 变一次，effect 再跑一次，
 * 而这时请求已经清空，于是落到「滚到底部」分支，把刚跳好的位置冲掉。
 * 保持 seq 不动，订阅方就收不到通知，不会自我覆盖。
 */
export const consumeMessageJump = () => {
  useMessageJump.setState((state) => ({ sessionId: null, messageId: null, seq: state.seq }))
}
