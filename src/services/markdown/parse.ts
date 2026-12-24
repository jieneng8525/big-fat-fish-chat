import type { Node as MdAstNode, Nodes, Parent, RootContent, Root, Text } from 'mdast'
import { findAndReplace } from 'mdast-util-find-and-replace'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-llm-math'
import type { Source } from '../chat/view.js'

/** 正文里的 [citation:N]，已换成对应来源 */
export interface CitationNode extends MdAstNode {
  type: 'citation'
  source: Source
}

declare module 'mdast' {
  interface RootContentMap {
    citation: CitationNode
  }

  interface PhrasingContentMap {
    citation: CitationNode
  }
}

const text = (value: string): Text => ({ type: 'text', value })

/**
 * 把 `\[ ... \]` 块里缩进不足的行补齐到开头 `\[` 那一行的缩进。
 *
 * 为什么需要：模型输出常见这种「列表项里公式」的缩进不一致（2026-12-24 真机遇到）：
 *
 *     *   剩余单晶硅厚度为：
 *         \[                       ← 4 个空格，在列表项里
 *     t_{\text{Si,剩余}} = ...     ← 顶格
 *     \]                           ← 顶格
 *
 * 解析器会把缩进的那一行 `\[` 当成列表项里的一个**空**公式块，
 * 而顶格的正文和 `\]` 落到了列表项外面，变成普通段落文字 —— 整段 LaTeX 原样显示。
 * 把块内各行补到与开头行相同的缩进，整块就解析成正常公式。
 *
 * 只处理成对出现的「`\[` 独占一行 … `\]` 独占一行」，并跳过围栏代码块（``` / ~~~），
 * 避免误伤代码示例或单行行内公式（`\[ x \]`）。
 */
const normalizeMathFences = (input: string): string => {
  const lines = input.split('\n')
  let fence: { marker: string; length: number } | null = null
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})/)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      const length = fenceMatch[1].length
      if (fence) {
        if (marker === fence.marker && length >= fence.length && /^[ \t]*[`~]+\s*$/.test(line)) {
          fence = null
        }
      } else {
        fence = { marker, length }
      }
      i++
      continue
    }
    if (fence) {
      i++
      continue
    }
    const open = line.match(/^([ \t]*)\\\[[ \t]*$/)
    if (open) {
      const indent = open[1]
      let j = i + 1
      while (j < lines.length && !/^[ \t]*\\\][ \t]*$/.test(lines[j])) {
        j++
      }
      if (j < lines.length) {
        for (let k = i + 1; k <= j; k++) {
          if (lines[k].length === 0) {
            continue
          }
          if (!lines[k].startsWith(indent)) {
            lines[k] = indent + lines[k]
          }
        }
        i = j
      }
    }
    i++
  }
  return lines.join('\n')
}

/**
 * 解析正文，并把渲染器不单独处理的节点提前换掉，渲染时无需再读原文：
 * - 传入 sources 时，[citation:N] 换成角标节点，找不到来源的直接去掉
 * - disableLink 时链接只保留文字
 * - 删除线保留原样的 ~ 定界符，脚注、引用式链接与定义显示原文
 */
export function toMdAst(
  input: string,
  { sources, disableLink }: { sources: Source[] | undefined; disableLink: boolean }
): Root {
  // 先把缩进不一致的公式围栏统一缩进，再交给解析器（见 normalizeMathFences 说明）
  const normalized = normalizeMathFences(input)
  const ast = fromMarkdown(normalized, {
    extensions: [
      // codeIndented 语法导致有前导空格的列表无法正常渲染
      { ...gfm(), disable: { null: ['codeIndented'] } },
      math({ singleDollarTextMath: true }),
    ],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  })
  if (sources) {
    const sourcesByIndex = new Map(sources.map((source) => [source.index, source]))
    findAndReplace(
      ast,
      [
        /\[citation:(\d+)\]/g,
        (_: string, index: string): CitationNode | '' => {
          const source = sourcesByIndex.get(Number(index))
          return source ? { type: 'citation', source } : ''
        },
      ],
      { ignore: ['linkReference'] }
    )
  }
  const raw = (node: Nodes) =>
    normalized.slice(node.position?.start.offset, node.position?.end.offset)
  // 先处理子节点，再按需把当前节点换成若干节点
  const simplify = (node: Nodes): Nodes[] => {
    if ('children' in node) {
      ;(node as Parent).children = node.children.flatMap(simplify) as RootContent[]
    }
    switch (node.type) {
      case 'link':
        return disableLink ? node.children : [node]
      case 'delete': {
        // 解析器保证首尾定界符等长
        const delimiter = raw(node).match(/^~+/)?.[0] ?? ''
        return [text(delimiter), ...node.children, text(delimiter)]
      }
      case 'footnoteReference':
      case 'imageReference':
      case 'linkReference':
        return [text(raw(node))]
      case 'footnoteDefinition':
      case 'definition':
        return [{ type: 'paragraph', children: [text(raw(node))] }]
      default:
        return [node]
    }
  }
  simplify(ast)
  return ast
}
