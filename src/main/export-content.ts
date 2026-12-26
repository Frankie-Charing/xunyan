import { basename, extname, join, resolve } from 'node:path'
import { copyFile, realpath, stat } from 'node:fs/promises'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { Draft, Workspace } from '../shared/types.js'

const markdown = unified().use(remarkParse).use(remarkGfm)

type Node = { type: string; depth?: number; children?: Node[]; url?: string; identifier?: string; alt?: string;
  position?: { start: { offset?: number }; end: { offset?: number } } }

export async function projectImage(workspace: Workspace, url: string) {
  if (!url.startsWith('materials/')) return null
  let name: string
  try { name = decodeURIComponent(url.slice('materials/'.length)) } catch { return null }
  if (name !== basename(name) || !/\.(png|jpe?g|webp)$/i.test(name) ||
      !workspace.materials.some(item => item.kind === 'file' && item.content === name)) return null
  const directory = join(workspace.project.root, 'materials')
  const path = join(directory, name)
  const base = await realpath(directory)
  if (base !== resolve(directory) || (await realpath(path).catch(() => '')) !== join(base, name)) return null
  if ((await stat(path)).size > 8_000_000) return null
  const ext = extname(name).toLowerCase()
  return { path, ext, mime: ext === '.jpg' || ext === '.jpeg' ? 'jpeg' : ext.slice(1) }
}

export async function exportContent(workspace: Workspace, draft: Draft, staging: string, assetPrefix: string) {
  const body = draft.body
  const tree = markdown.parse(body) as Node
  const images: Node[] = []
  const definitions = new Map<string, string>()
  function visit(node: Node) {
    if (node.type === 'image' || node.type === 'imageReference') images.push(node)
    if (node.type === 'definition' && node.identifier && node.url) definitions.set(node.identifier, node.url)
    node.children?.forEach(visit)
  }
  visit(tree)
  const copies = new Map<string, string>()
  let result = body
  for (const image of images.reverse()) {
    const url = image.url ?? definitions.get(image.identifier ?? '')
    const start = image.position?.start.offset
    const end = image.position?.end.offset
    if (!url?.startsWith('materials/') || start === undefined || end === undefined) continue
    if (!copies.has(url)) {
      const source = await projectImage(workspace, url)
      if (!source) continue
      const output = 'asset-' + (copies.size + 1) + source.ext
      await copyFile(source.path, join(staging, output), 1)
      copies.set(url, output)
    }
    const alt = (image.alt ?? '').replace(/[\\\[\]]/g, '\\$&')
    result = result.slice(0, start) + '![' + alt + '](' + assetPrefix + copies.get(url) + ')' + result.slice(end)
  }
  const title = draft.title.replace(/[\\`*_{}\[\]<>#+!|]/g, '\\$&').replace(/\r?\n/g, ' ')
  if (tree.children?.[0]?.type !== 'heading' || tree.children[0].depth !== 1 ||
      body.split(/\r?\n/, 1)[0]?.replace(/^#\s+|\s+#+$/g, '').trim() !== draft.title.trim()) {
    result = '# ' + title + '\n\n' + result
  }
  return { markdown: result, assets: [...copies.values()] }
}
