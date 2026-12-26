import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { AppError } from './store.js'

const exec = promisify(execFile)
export const audioExtensions = /\.(wav|mp3|m4a|aac|ogg|oga|opus|mp4|flac|webm)$/i
const python = () => process.env.XUNYAN_ASR_PYTHON || 'D:/Programme/VoiceStudio/.venv/Scripts/python.exe'

export class ChatMedia {
  private download?: Promise<void>
  constructor(private root: string, private model: string) {}

  status() {
    return { engine: existsSync(python()), model: ['.verified', 'config.json', 'model.bin', 'tokenizer.json'].every(file => existsSync(join(this.model, file))) }
  }

  async enable() {
    if (!this.status().engine) throw new AppError('VOICE', '未找到本机 Faster Whisper 环境。可先粘贴已有转写。')
    if (!this.status().model) {
      this.download ??= (async () => {
        await mkdir(this.model, { recursive: true })
        try {
          await exec(python(), [join(this.root, 'desktop', 'transcribe-chat.py'), 'download', this.model],
            { windowsHide: true, maxBuffer: 4_000_000, timeout: 12 * 60_000 })
        } catch { throw new AppError('VOICE', '模型下载未完成。可检查网络后重试。') }
      })().finally(() => { this.download = undefined })
      await this.download
    }
    return this.status()
  }

  async transcribe(source: string, directory: string, signal: AbortSignal) {
    if (!this.status().model || !this.status().engine) throw new AppError('VOICE', '请先启用离线转写，或粘贴已有转写。')
    if (!audioExtensions.test(extname(source)) || (await stat(source)).size > 30_000_000) throw new AppError('VOICE', '请选择 30 MB 内的常见音频文件。')
    const result = join(directory, randomUUID() + '.json')
    try {
      await exec(python(), [join(this.root, 'desktop', 'transcribe-chat.py'), 'transcribe', this.model, source, result],
        { windowsHide: true, timeout: 240_000, signal, env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } })
      const value = JSON.parse(await readFile(result, 'utf8'))
      if (typeof value.text !== 'string' || !value.text.trim()) throw new Error()
      return String(value.text).slice(0, 75000)
    } catch { throw new AppError('VOICE', '本机转写未得到可用文字，请补充该条语音的文字。') }
    finally { await rm(result, { force: true }) }
  }
}
