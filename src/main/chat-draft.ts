import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { z } from 'zod'
import { chatSourceTarget } from '../shared/chat.js'
import { AppError } from './store.js'

export const chatMarks = z.array(z.object({ quote: z.string(), refs: z.array(z.number().int()) }))
export const chatWritingStyle = '围绕事件和问题整合聊天、链接正文及其他材料，同一事件的事实、讨论、补充和分歧放在一起。' +
  '保留所有有用信息和不同观点，合并重复。按本批要求选择篇幅和层次，普通转发人只在归属会影响理解时才写入正文。' +
  '正文只写资料明确说明的事件时间或行动期限。不要按消息时间或来源逐条写。' +
  '引用原文时只用资料给出的真实网址。sources 的 quote 是成稿正文里唯一出现的、无 Markdown 格式的完整短句，refs 是支持这句的资料编号。'

const markdown = unified().use(remarkParse).use(remarkGfm)
type Node = { type: string; url?: string; title?: string; children?: Node[]; position?: { start: { offset?: number }; end: { offset?: number } } }
type Edit = { start: number; end: number; text: string }

function applyEdits(body: string, edits: Edit[]) {
  for (const edit of edits.sort((a, b) => b.start - a.start)) body = body.slice(0, edit.start) + edit.text + body.slice(edit.end)
  return body
}

export function chatDraftText(body: string) {
  const edits: Edit[] = []
  function walk(node: Node) {
    if (node.type === 'link' && node.url === chatSourceTarget) {
      const start = node.position?.start.offset, end = node.position?.end.offset
      const first = node.children?.[0]?.position?.start.offset, last = node.children?.at(-1)?.position?.end.offset
      if (start !== undefined && end !== undefined && first !== undefined && last !== undefined) {
        edits.push({ start, end, text: body.slice(first, last) })
      }
      return
    }
    node.children?.forEach(walk)
  }
  walk(markdown.parse(body) as Node)
  return applyEdits(body, edits)
}

export function markChatSources(body: string, marks: z.infer<typeof chatMarks>, times: string[][], previous = '', requireAll = false) {
  const plain: { start: number; end: number }[] = []
  const edits: Edit[] = []
  const covered = new Set<number>()
  function walk(node: Node) {
    if (node.type === 'link' || node.type === 'linkReference' || node.type === 'heading') return
    if (node.type === 'text') {
      const start = node.position?.start.offset, end = node.position?.end.offset
      if (start !== undefined && end !== undefined) plain.push({ start, end })
    }
    node.children?.forEach(walk)
  }
  walk(markdown.parse(body) as Node)
  function find(quote: string) {
    if (!quote.trim() || /[\r\n\[\]\\]/.test(quote)) return
    const matches = plain.flatMap(pos => {
      const text = body.slice(pos.start, pos.end)
      const index = text.indexOf(quote)
      if (index < 0) return []
      return text.indexOf(quote, index + 1) >= 0 ? [pos.start + index, pos.start + index] : [pos.start + index]
    })
    if (matches.length !== 1) return
    const start = matches[0], end = start + quote.length
    if (edits.some(edit => start < edit.end && end > edit.start)) return
    return { start, end }
  }
  for (const mark of marks) {
    const range = find(mark.quote)
    if (!range || !mark.refs.length || mark.refs.some(ref => !times[ref - 1])) throw new AppError('RESULT', '成稿的来源标注无法对应正文。')
    mark.refs.forEach(ref => covered.add(ref))
    const stamps = [...new Set(mark.refs.flatMap(ref => times[ref - 1]))].sort()
    if (stamps.length) edits.push({ ...range, text: `[${mark.quote}](${chatSourceTarget} "消息时间：${stamps.join('、')}")` })
  }
  if (requireAll && covered.size !== times.length) throw new AppError('RESULT', '有已提炼的信息未写进成稿。')
  function preserve(node: Node) {
    if (node.type === 'link' && node.url === chatSourceTarget && node.title?.startsWith('消息时间：')) {
      const start = node.position?.start.offset, end = node.position?.end.offset
      const first = node.children?.[0]?.position?.start.offset, last = node.children?.at(-1)?.position?.end.offset
      if (start === undefined || end === undefined || first === undefined || last === undefined) return
      const range = find(previous.slice(first, last))
      if (range) edits.push({ ...range, text: previous.slice(start, end) })
    } else node.children?.forEach(preserve)
  }
  if (previous) preserve(markdown.parse(previous) as Node)
  return applyEdits(body, edits)
}
