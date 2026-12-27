import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { strFromU8, unzipSync } from 'fflate'
import { extractText, getDocumentProxy } from 'unpdf'
import type { MaterialPreview } from '../shared/types.js'
import { officeText } from './office.js'

const maxBytes = 30_000_000
const maxText = 75_000
const imageTypes: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
}

const runFile = promisify(execFile)
const reader = fileURLToPath(new URL('../../desktop/read-material.ps1', import.meta.url))
export type OcrLine = { text: string; x: number; y: number; width: number; height: number; words?: OcrLine[] }

export async function layoutOcr(file: string, scratch: string, signal: AbortSignal, words = false) {
  const output = await mkdtemp(join(scratch, 'xunyan-ocr-'))
  try {
    await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', reader, file, output, words ? 'ocr-layout-words' : 'ocr-layout'],
      { windowsHide: true, timeout: 25_000, signal })
    return JSON.parse((await readFile(join(output, 'result.json'), 'utf8')).replace(/^\uFEFF/, '')) as OcrLine[]
  } finally { await rm(output, { recursive: true, force: true }) }
}

async function windowsRead(file: string, mode: string, signal?: AbortSignal, pages: number[] = [], scratch = tmpdir()) {
  const output = await mkdtemp(join(scratch, 'xunyan-read-'))
  try {
    await runFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', reader, file, output, mode, pages.join(',') || '0'],
      { windowsHide: true, timeout: 100_000, signal })
    const rows: { index: number; text?: string; label?: string; file?: string }[] =
      JSON.parse((await readFile(join(output, 'result.json'), 'utf8')).replace(/^\uFEFF/, ''))
    for (const row of rows) if (row.text) row.text = row.text.replace(/(?<=\p{Script=Han}) +(?=\p{Script=Han})/gu, '')
    const visuals: MaterialPreview['visuals'] = []
    let bytesTotal = 0
    for (const row of rows.filter(item => item.file)) {
      const path = join(output, basename(row.file!))
      const size = (await stat(path)).size
      if (size > 2_000_000 || bytesTotal + size > 12_000_000) continue
      bytesTotal += size
      const bytes = await readFile(path)
      const mime = bytes[0] === 0x89 && bytes[1] === 0x50 ? 'png' : 'jpeg'
      visuals.push({ index: row.index, label: row.label ?? String(row.index), image: `data:image/${mime};base64,` + bytes.toString('base64') })
    }
    return { rows, visuals }
  } finally { await rm(output, { recursive: true, force: true }) }
}

function xmlText(value: string) {
  return value.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (encoded, token: string) => {
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
    if (named[token]) return named[token]
    if (token[0] !== '#') return encoded
    const n = token[1] === 'x' ? Number.parseInt(token.slice(2), 16) : Number(token.slice(1))
    return Number.isInteger(n) && n >= 1 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : encoded
  })
}

export function wordText(bytes: Uint8Array) {
  const { 'word/document.xml': document } = unzipSync(bytes, {
    filter: item => item.name === 'word/document.xml' && item.originalSize <= 4_000_000,
  })
  if (!document) return '待核：Word 正文不可读或超过解析上限。'
  const xml = strFromU8(document)
  const paragraphs = [...xml.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)]
  return paragraphs.map(paragraph => [...paragraph[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)]
    .map(match => xmlText(match[1])).join('')).filter(Boolean).join('\n')
}

export async function extractAttachment(file: string, signal?: AbortSignal, showVisuals = false, scratch?: string): Promise<MaterialPreview> {
  signal?.throwIfAborted()
  const ext = extname(file).toLowerCase()
  const result: MaterialPreview = { text: '', issues: [], visuals: [] }
  function finish(text = '') {
    if (text.length > maxText) result.issues.push('仅保留每份材料的前 75,000 字符。')
    result.text = text.slice(0, maxText)
    return result
  }
  function missing(issue: string) { result.issues.push(issue); return result }
  if ((await stat(file)).size > maxBytes) return missing('附件超过 30 MB，请提供需要整理的片段。')
  if (/^\.(md|txt|csv|tsv|json|log|xml)$/.test(ext)) return finish(await readFile(file, 'utf8'))
  if (!imageTypes[ext] && !['.pdf', '.docx', '.xlsx', '.pptx'].includes(ext)) return missing('该格式暂不支持。可改用摘录、截图或 PDF。')
  const bytes = await readFile(file)
  if (imageTypes[ext]) {
    if (bytes.length > 8_000_000) return missing('图片超过 8 MB，请缩小后重新添加。')
    result.visuals.push({ index: 1, label: '原图', image: `data:${imageTypes[ext]};base64,${bytes.toString('base64')}` })
    try {
      const { rows } = await windowsRead(file, 'ocr', signal, [], scratch)
      if (!rows[0]?.text) result.issues.push('未识别到图片文字，原图仍可提交。')
      return finish(rows[0]?.text)
    } catch { signal?.throwIfAborted(); return missing('Windows OCR 未能处理图片，原图仍可提交。') }
  }
  if (ext === '.docx') {
    const text = wordText(bytes)
    return !text || text.startsWith('待核：') ? missing(text || '没有提取到 Word 正文。') : finish(text)
  }
  if (ext === '.xlsx' || ext === '.pptx') {
    const excel = ext === '.xlsx'
    const office = officeText(bytes, excel)
    result.issues.push(...office.issues)
    if (showVisuals) {
      if (office.unsafe) result.issues.push('Office 文件含外部引用或活动内容，仅提取本地文字。')
      else {
        try {
          const { visuals, rows } = await windowsRead(file, excel ? 'excel' : 'slides', signal, [], scratch)
          result.visuals = visuals
          if (!visuals.length) result.issues.push('没有可用的 Office 画面。')
          if (rows.length !== visuals.length || rows.length >= 60) result.issues.push('部分 Office 画面达到预览上限。')
        } catch { signal?.throwIfAborted(); result.issues.push('本机 WPS 或 Office 未能渲染画面，仍可使用已提取文字。') }
      }
    } else if (office.embedded) result.issues.push('图表和图片需要在材料预览中选择画面。')
    return finish(office.text)
  }
  const pdf = await getDocumentProxy(new Uint8Array(bytes))
  const halt = () => { void pdf.loadingTask.destroy().catch(() => {}) }
  signal?.addEventListener('abort', halt, { once: true })
  try {
    signal?.throwIfAborted()
    const pageNumbers = Array.from({ length: Math.min(60, pdf.numPages) }, (_, i) => i + 1)
    if (pdf.numPages > 60) result.issues.push('PDF 超过 60 页，仅处理前 60 页。')
    const pages = (await extractText(pdf, { mergePages: false, pages: pageNumbers })).text
    const missingPages = pageNumbers.filter(page => !pages[page - 1]?.trim())
    if (missingPages.length) {
      try {
        const { rows } = await windowsRead(file, 'pdf', signal, missingPages, scratch)
        for (const row of rows) if (row.text?.trim()) pages[row.index - 1] = row.text
      } catch { signal?.throwIfAborted() }
      const unread = missingPages.filter(page => !pages[page - 1]?.trim())
      if (unread.length) result.issues.push('未能读取的 PDF 页：' + unread.join('、') + '。')
    }
    return finish(pages.flatMap((page, index) => page?.trim() ? [`[第 ${index + 1} 页]\n${page}`] : []).join('\n\n'))
  } finally {
    signal?.removeEventListener('abort', halt)
    await pdf.loadingTask.destroy()
  }
}
