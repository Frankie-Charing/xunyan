import { lookup } from 'node:dns/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import ipaddr from 'ipaddr.js'
import { AppError } from './store.js'

export function publicUrl(input: string): URL {
  let url: URL
  try { url = new URL(input) } catch { throw new AppError('INPUT', '请输入完整的公开网址。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !url.hostname.includes('.') || url.port || ipaddr.isValid(url.hostname.replace(/^\[|\]$/g, ''))) {
    throw new AppError('INPUT', '仅支持无需登录的公开 HTTP 或 HTTPS 域名。')
  }
  return url
}

export async function readPublicLink(input: string, signal: AbortSignal): Promise<string> {
  let url = publicUrl(input)
  for (let i = 0; i < 4; i++) {
    const addresses = await lookup(url.hostname, { all: true })
    if (!addresses.length || addresses.some(record => ipaddr.process(record.address).range() !== 'unicast')) {
      throw new AppError('LINK', '网址指向非公开地址。')
    }
    const remote = addresses[0]
    const response = await new Promise<import('node:http').IncomingMessage>((done, fail) => {
      const get = url.protocol === 'https:' ? httpsGet : httpGet
      const request = get(url, {
        signal, timeout: 10_000, family: remote.family,
        lookup: (_host, _options, callback) => callback(null, remote.address, remote.family),
        headers: { 'Accept': 'text/html,text/plain,application/xhtml+xml', 'User-Agent': 'Xunyan/0.1' },
      }, done)
      request.on('timeout', () => request.destroy(new Error('网页响应超时')))
      request.on('error', fail)
    })
    if ((response.statusCode ?? 0) >= 300 && (response.statusCode ?? 0) < 400 && response.headers.location) {
      response.destroy()
      url = publicUrl(new URL(response.headers.location, url).href)
      continue
    }
    if (response.statusCode !== 200 || !/^(text\/(html|plain)|application\/xhtml\+xml)(;|$)/i.test(response.headers['content-type'] ?? '')) {
      response.destroy()
      throw new AppError('LINK', '页面无法读取为公开文字。')
    }
    let bytes = 0
    const pieces: Buffer[] = []
    for await (const raw of response) {
      const piece = Buffer.from(raw)
      bytes += piece.length
      if (bytes > 1_000_000) break
      pieces.push(piece)
    }
    const text = Buffer.concat(pieces).toString('utf8')
      .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
      .replace(/\s+/g, ' ').trim().slice(0, 24_000)
    if (!text) throw new AppError('LINK', '网页没有提取到可用文字。')
    return bytes > 1_000_000 || text.length === 24_000 ? text + '\n[正文过长，保留前段]' : text
  }
  throw new AppError('LINK', '网页重定向次数过多。')
}
