import { dirname, join } from 'node:path'
import { DOMParser } from '@xmldom/xmldom'
import { strFromU8, unzipSync } from 'fflate'

export function officeText(bytes: Uint8Array, excel: boolean) {
  const prefix = excel ? 'xl/' : 'ppt/'
  let unpacked = 0
  let embedded = false
  let unsafe = false
  const parts = unzipSync(bytes, { filter: item => {
    const name = item.name.toLowerCase()
    if (/\/(?:media|charts|drawings)\//.test(name)) embedded = true
    if (/vba(project|data)|(?:^|\/)(?:activex|embeddings|externallinks|querytables)\/|connections\.xml$/.test(name)) unsafe = true
    if (!(item.name.startsWith(prefix) || item.name === '[Content_Types].xml') || !/\.(xml|rels)$/.test(item.name)) return false
    unpacked += item.originalSize
    if (unpacked > 32_000_000 || item.originalSize > 8_000_000) throw new Error('Office 材料的解压内容超过上限。')
    return true
  } })
  const xml = (entry: string): Document | undefined => {
    if (!parts[entry]) return undefined
    const source = strFromU8(parts[entry])
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('Office 材料含有不支持的 XML 声明。')
    return new DOMParser({ errorHandler: { warning: () => {}, error: () => { throw new Error('Office 材料 XML 无效。') },
      fatalError: () => { throw new Error('Office 材料 XML 无效。') } } }).parseFromString(source, 'application/xml')
  }
  const elements = (node: Document | Element | undefined, name: string) =>
    Array.from(node?.getElementsByTagNameNS('*', name) ?? [])
  const runs = (node: Element) => elements(node, 't').map(item => item.textContent).join('')
  const relation = (part: string, doc: Element, kind?: string) => {
    const base = dirname(part).replaceAll('\\', '/')
    const rels = xml(base + '/_rels/' + part.split('/').at(-1) + '.rels')
    const ref = elements(rels, 'Relationship').find(el => kind
      ? el.getAttribute('Type')?.endsWith('/' + kind)
      : el.getAttribute('Id') === (doc.getAttribute('r:id') || doc.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')))
    const target = ref?.getAttribute('Target')
    if (!target || ref?.getAttribute('TargetMode') === 'External') return undefined
    const path = new URL(target, 'https://office.invalid/' + base + '/').pathname.slice(1)
    return path.startsWith(prefix) ? path : undefined
  }
  const main = excel ? 'xl/workbook.xml' : 'ppt/presentation.xml'
  const manifest = xml(main)
  if (!manifest) throw new Error('无法读取 Office 文档结构。')
  const order = elements(manifest, excel ? 'sheet' : 'sldId')
  const issues: string[] = []
  if (order.length > 60) issues.push('只读取前 60 个工作表或幻灯片。')
  if (xml('[Content_Types].xml')?.documentElement?.textContent?.includes('macroEnabled')) unsafe = true
  if (Object.values(parts).some(data => /TargetMode\s*=\s*['"]External['"]|macroEnabled|\bddeLink\b/i.test(strFromU8(data)))) unsafe = true
  const shared = elements(xml('xl/sharedStrings.xml'), 'si').map(runs)
  let missingFormula = false
  let skippedRows = false
  const sections = order.slice(0, 60).map((item, index) => {
    const label = excel ? '工作表 ' + (item.getAttribute('name') || index + 1) : '幻灯片 ' + (index + 1)
    const path = relation(main, item)
    const section = path ? xml(path) : undefined
    if (!section) { issues.push(label + '的正文不可读。'); return '[' + label + ']' }
    if (excel) {
      const rows = elements(section, 'row')
      if (rows.length > 1500) skippedRows = true
      return '[' + label + ']\n' + rows.slice(0, 1500).map(row =>
        elements(row, 'c').map(cell => {
          const type = cell.getAttribute('t')
          const raw = elements(cell, 'v')[0]?.textContent
          const formula = elements(cell, 'f')[0]?.textContent
          if (formula && !raw) missingFormula = true
          const value = type === 's' ? shared[Number(raw)] : type === 'inlineStr' ? runs(cell) : raw
          return value || formula ? cell.getAttribute('r') + ': ' + (value || '待核（公式无缓存）') : ''
        }).filter(Boolean).join('\t')).filter(Boolean).join('\n')
    }
    const paragraphs = elements(section, 'p').map(runs).filter(Boolean)
    const attachment = relation(path!, section.documentElement!, 'notesSlide')
    const notes = attachment ? elements(xml(attachment), 'p').map(runs).filter(Boolean) : []
    return '[' + label + ']\n' + paragraphs.join('\n') + (notes.length ? '\n备注：' + notes.join('\n') : '')
  })
  if (missingFormula) issues.push('部分公式没有可用的缓存值。')
  if (skippedRows) issues.push('部分工作表超过 1500 行，仅提取每表前 1500 行。')
  return { text: sections.join('\n\n'), issues, embedded, unsafe }
}
