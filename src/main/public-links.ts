import { lookup } from 'node:dns/promises'
import { get as httpGet } from 'node:http'
import type { IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import ipaddr from 'ipaddr.js'
import { AppError } from './store.js'

export const clippedPublicArticle = '[正文过长，保留前段]'
const wechatArticlesHost = 'mp.weixin.qq.com'
const fakeIpRange = ipaddr.IPv4.parse('198.18.0.0')
const tencentDns = new URL('https://doh.pub/dns-query?name=mp.weixin.qq.com&type=A')
type Address = { address: string; family: number }

export function needsWechatPublicDns(url: URL, addresses: Address[]) {
  return url.protocol === 'https:' && url.hostname === wechatArticlesHost && addresses.length > 0 && addresses.every(({ address }) => {
    const ip = ipaddr.process(address)
    return ip instanceof ipaddr.IPv4 && ip.match(fakeIpRange, 15)
  })
}

function requestPinned(url: URL, remote: Address, signal: AbortSignal, accept: string) {
  return new Promise<IncomingMessage>((done, fail) => {
    const get = url.protocol === 'https:' ? httpsGet : httpGet
    const request = get(url, {
      agent: false, signal, timeout: 10_000, family: remote.family,
      lookup: (_host, _options, callback) => callback(null, remote.address, remote.family),
      headers: { Accept: accept, 'User-Agent': 'Xunyan/0.1' },
    }, done)
    request.on('timeout', () => request.destroy(new Error('网页响应超时')))
    request.on('error', fail)
  })
}

export function wechatDnsAddresses(json: unknown): Address[] {
  const reply = json as { Status?: number; TC?: boolean; Answer?: { type?: number; data?: string }[] } | null
  if (reply?.Status !== 0 || reply.TC || !Array.isArray(reply.Answer)) return []
  const records = reply.Answer.filter(row => row?.type === 1)
  if (records.some(({ data }) => typeof data !== 'string' || !ipaddr.IPv4.isValidFourPartDecimal(data) || ipaddr.IPv4.parse(data).range() !== 'unicast')) return []
  return records.map(row => ({ address: row.data!, family: 4 }))
}

async function resolveWechatPublic(signal: AbortSignal) {
  try {
    // DNSPod receives only the fixed public WeChat domain, without the article URL or query string.
    const response = await requestPinned(tencentDns, { address: '1.12.12.12', family: 4 },
      AbortSignal.any([signal, AbortSignal.timeout(4500)]), 'application/dns-json')
    if (response.statusCode !== 200) { response.destroy(); return [] }
    const chunks: Buffer[] = []
    let size = 0
    for await (const raw of response) {
      const chunk = Buffer.from(raw)
      size += chunk.length
      if (size > 16_384) return []
      chunks.push(chunk)
    }
    return wechatDnsAddresses(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch { signal.throwIfAborted(); return [] }
}

export function wechatVerificationPage(url: URL) {
  return url.hostname === wechatArticlesHost && /^\/mp\/wappoc_appmsgcaptcha\/?$/.test(url.pathname)
}

export function isWechatArticle(url: URL) {
  return url.protocol === 'https:' && url.hostname === wechatArticlesHost && /^\/s(?:\/[\w-]+)?\/?$/.test(url.pathname)
}

const verificationRequired = '微信要求完成访问验证。可在官方客户端中打开原文，再把正文保存为文本并用「补充本机文件」加入本条分享。'

function htmlRegion(html: string, opening: RegExp) {
  const match = opening.exec(html)
  if (!match) return
  const start = match.index + match[0].length
  const boundary = new RegExp(`</?${match[1]}\\b[^>]*>`, 'gi')
  boundary.lastIndex = start
  let depth = 1
  for (let tag = boundary.exec(html); tag; tag = boundary.exec(html)) {
    if (tag[0].startsWith('</')) { if (!--depth) return html.slice(start, tag.index) }
    else if (!tag[0].endsWith('/>')) depth++
  }
}

function htmlText(html: string) {
  const entities: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
  return html.replace(/<(?:br\b[^>]*|\/(?:p|div|section|article|h[1-6]|li|tr|blockquote))\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, name: string) => {
      if (!name.startsWith('#')) return entities[name.toLowerCase()] ?? raw
      const hex = name.slice(0, 2).toLowerCase() === '#x'
      const value = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
      return value > 0 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff) ? String.fromCodePoint(value) : raw
    }).replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function publicArticleText(raw: string, hostname: string, plain = false, truncated = false) {
  if (plain) return raw.trim() + (truncated ? '\n' + clippedPublicArticle : '')
  const html = raw.replace(/<!--[\s\S]*?-->|<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  const pick = (id: string) => htmlRegion(html, new RegExp(`<([a-z][a-z\\d]*)\\b[^>]*\\sid\\s*=\\s*["']${id}["'][^>]*>`, 'i'))
  const article = pick('js_content') ?? htmlRegion(html, /<(article|main)\b[^>]*>/i)
  if (!article && truncated) return clippedPublicArticle
  const title = pick('activity-name') ?? htmlRegion(html, /<(title)\b[^>]*>/i)
  const full = htmlText(article ?? html)
  if (!article && hostname === wechatArticlesHost && /wappoc_appmsgcaptcha|当前环境异常|完成验证后(?:即可|继续)|安全验证/.test(full)) {
    throw new AppError('LINK_VERIFY', verificationRequired)
  }
  if (hostname === wechatArticlesHost && !article || !article && /^(?:微信公众平台\s*)?(?:登录|安全验证|访问受限|环境异常|无法查看)/.test(htmlText(title ?? ''))) {
    throw new AppError('LINK', '网页未返回公开文章正文，可能需要登录或验证。')
  }
  if (!full) throw new AppError('LINK', '网页没有提取到可用正文。')
  return article ? [title && htmlText(title), full].filter(Boolean).join('\n\n') : full
}

export function publicUrl(input: string): URL {
  let url: URL
  try { url = new URL(input) } catch { throw new AppError('INPUT', '请输入完整的公开网址。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !url.hostname.includes('.') || url.port || ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new AppError('INPUT', '仅支持无需登录的公开 HTTP 或 HTTPS 域名。')
  }
  return url
}

const articleAccept = 'text/html,text/plain,application/xhtml+xml'

async function responseText(body: AsyncIterable<Uint8Array>, hostname: string, contentType: string) {
  let bytes = 0
  const pieces: Buffer[] = []
  for await (const raw of body) {
    const piece = Buffer.from(raw)
    pieces.push(piece.subarray(0, 1_000_000 - bytes))
    bytes += piece.length
    if (bytes > 1_000_000) break
  }
  const raw = Buffer.concat(pieces).toString('utf8')
  const text = publicArticleText(raw, hostname, /^text\/plain\b/i.test(contentType), bytes > 1_000_000)
  if (!text) throw new AppError('LINK', '网页没有提取到可用文字。')
  return text.length > 24_000 ? text.slice(0, 24_000) + '\n' + clippedPublicArticle : text
}

export async function readPublicLink(input: string, signal: AbortSignal): Promise<string> {
  let url = publicUrl(input)
  let wechatPublic: Address[] | undefined
  for (let i = 0; i < 4; i++) {
    signal.throwIfAborted()
    if (wechatVerificationPage(url)) throw new AppError('LINK_VERIFY', verificationRequired)
    let addresses = await lookup(url.hostname, { all: true })
    if (needsWechatPublicDns(url, addresses)) {
      wechatPublic ??= await resolveWechatPublic(signal)
      if (!wechatPublic.length) throw new AppError('LINK_DNS', '本机 DNS 返回代理占位地址，未能核实微信的公开地址。')
      addresses = wechatPublic
    }
    if (!addresses.length || addresses.some(record => ipaddr.process(record.address).range() !== 'unicast')) {
      throw new AppError('LINK', '网址指向非公开地址。')
    }
    let status: number, location: string | null | undefined, contentType: string, body: AsyncIterable<Uint8Array> | null, discard: () => void
    if (isWechatArticle(url) && process.versions.electron) {
      // The isolated Chromium session uses the normal browser network stack without cookies, scripts, or subresources.
      const { session } = await import('electron')
      const response = await session.fromPartition('xunyan-public-articles', { cache: false }).fetch(url.href, {
        signal, credentials: 'omit', redirect: 'manual', headers: { Accept: articleAccept },
      })
      status = response.status
      location = response.headers.get('location')
      contentType = response.headers.get('content-type') ?? ''
      body = response.body
      discard = () => { void response.body?.cancel().catch(() => {}) }
    } else {
      const response = await requestPinned(url, addresses[0], signal, articleAccept)
      status = response.statusCode ?? 0
      location = response.headers.location
      contentType = response.headers['content-type'] ?? ''
      body = response
      discard = () => { response.destroy() }
    }
    if (status >= 300 && status < 400 && location) {
      discard()
      url = publicUrl(new URL(location, url).href)
      continue
    }
    if (status !== 200 || !body || !/^(text\/(html|plain)|application\/xhtml\+xml)(;|$)/i.test(contentType)) {
      discard()
      throw new AppError('LINK', '页面无法读取为公开文字。')
    }
    return responseText(body, url.hostname, contentType)
  }
  throw new AppError('LINK', '网页重定向次数过多。')
}
