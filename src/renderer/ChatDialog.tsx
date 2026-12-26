import { useEffect, useState } from 'react'
import type { ClipboardEvent, FormEvent } from 'react'
import { chatTime, type ChatCandidate, type ChatCheck, type ChatMessage, type ChatPreview, type ChatProgress, type ChatScope, type MessageKind } from '../shared/chat'
import type { Draft } from '../shared/types'
import { call, message } from './api'
import { Feedback, Modal } from './Controls'

const platforms = { qq: 'QQ', wechat: '微信' }
const kinds: Record<MessageKind, string> = { text: '文字', voice: '语音', image: '图片', file: '文件', share: '分享' }
function today() {
  const date = new Date()
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}
function newItem(scope: ChatScope): ChatMessage {
  return { id: '', at: scope.start, sender: '', kind: 'text', text: '' }
}

export function ChatDialog({ projectId, blocked, drafts, beforeSubmit, onClose }: {
  projectId: string; blocked: boolean; drafts: Draft[]; beforeSubmit: () => Promise<boolean>; onClose: () => void
}) {
  const [scope, setScope] = useState<ChatScope>({ platform: 'qq', kind: 'group', chat: '', start: today(), end: '' })
  const [preview, setPreview] = useState<ChatPreview>()
  const [candidates, setCandidates] = useState<ChatCandidate[]>()
  const [archive, setArchive] = useState('')
  const [excluded, setExcluded] = useState<string[]>([])
  const [check, setCheck] = useState<ChatCheck>()
  const [editor, setEditor] = useState<ChatMessage>()
  const [recording, setRecording] = useState('')
  const [voice, setVoice] = useState<{ engine: boolean; model: boolean }>()
  const [instructions, setInstructions] = useState('')
  const [target, setTarget] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [automatic, setAutomatic] = useState<ChatProgress | null>(null)
  const [image, setImage] = useState<string | null>(null)
  const input = { projectId }
  const selected = preview?.messages.filter(item => !excluded.includes(item.id)) ?? []

  async function action(label: string, operation: () => Promise<void>) {
    setBusy(label); setError(''); setNotice('')
    try { await operation() } catch (issue) { setError(message(issue)) }
    finally { setBusy('') }
  }
  useEffect(() => {
    void call<ChatPreview | null>('chatPreview', input).then(value => {
      if (value) { setScope(value.scope); setPreview(value) }
    }).catch(issue => setError(message(issue)))
    void call<typeof voice>('chatVoiceStatus').then(setVoice).catch(() => {})
    void call<ChatProgress | null>('chatAutoStatus', input).then(setAutomatic).catch(() => {})
  }, [projectId])

  const tracking = automatic?.phase === 'reading' || automatic?.phase === 'organizing' || automatic?.phase === 'paused'
  useEffect(() => {
    if (!tracking) { if (automatic) setImage(null); return }
    let closed = false
    const timer = window.setInterval(() => {
      void call<ChatProgress | null>('chatAutoStatus', { projectId }).then(value => {
        if (!closed) setAutomatic(value)
      }).catch(() => {})
    }, 800)
    return () => { closed = true; window.clearInterval(timer) }
  }, [tracking, projectId])

  async function begin() {
    const wanted = { ...scope, chat: scope.chat.trim(), end: scope.end || scope.start }
    if (!wanted.chat) throw new Error('请填写会话显示名。')
    if (preview && JSON.stringify(preview.scope) === JSON.stringify(wanted)) return
    setPreview(await call<ChatPreview>('chatBegin', { ...input, scope: wanted }))
    setExcluded([])
  }

  async function read(fromCandidate: boolean) {
    await begin()
    setPreview(await call<ChatPreview>('chatRead', { ...input, fromCandidate }))
    setCandidates(undefined)
  }

  async function saveMessage(event: FormEvent) {
    event.preventDefault()
    if (!editor) return
    const { id, at, sender, kind, text, url, duration, transcript } = editor
    await action('保存消息…', async () => {
      setPreview(await call<ChatPreview>('chatEdit', { ...input, messageId: id || undefined, at, sender, kind, text,
        url: url?.trim() || undefined, duration, transcript }))
      setEditor(undefined)
    })
  }

  function pasteImage(event: ClipboardEvent, id: string) {
    if (busy) return
    const file = [...event.clipboardData.files].find(item => /image\/(?:png|jpeg|webp)/.test(item.type))
    if (!file) return
    event.preventDefault()
    void action('读取截图…', async () => {
      const image = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
      })
      setPreview(await call<ChatPreview>('chatImage', { ...input, messageId: id, image }))
    })
  }

  async function discard(close: boolean) {
    await call('chatClear', input)
    if (close) onClose()
    else { setPreview(undefined); setCandidates(undefined); setEditor(undefined); setCheck(undefined); setExcluded([]); setArchive('') }
  }

  if (automatic) return <Modal title="读取并整理聊天记录" busy={!!busy} error={error} onClose={() => {
    if (!tracking) onClose()
    else void action('停止并清理聊天暂存…', () => discard(true))
  }}>
    <p role="status">{automatic.phase === 'reading' ? '正在读取' : automatic.phase === 'organizing' ? 'Codex 正在整理' :
      automatic.phase === 'paused' ? '已暂停，可在本批续读' : automatic.phase === 'failed' ? '整理未完成' : '本批已结束'}
      {' · '}{automatic.pages} 页 · {automatic.count} 条 · 已补 {automatic.media} 项媒体</p>
    {automatic.first && <p>{automatic.first.replace('T', ' ')} 至 {automatic.last?.replace('T', ' ')}</p>}
    {automatic.coverage.length > 0 && <details><summary>逐日覆盖</summary><ul>
      {automatic.coverage.map(day => <li key={day.at}>{day.at} · {day.count} 条 · {{
        verified: '覆盖已核实', empty: '已核实为空', partial: '部分读到', unknown: '覆盖未知',
      }[day.state]}</li>)}
    </ul></details>}
    {automatic.issues.length > 0 && <ul className="workflow-issues">{automatic.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
    {automatic.usage && <p>Codex 用量 · 输入 {automatic.usage.inputTokens} · 输出 {automatic.usage.outputTokens} token</p>}
    {!!automatic.pictures?.length && <details><summary>已读图片</summary>
      {automatic.pictures.map(item => <button className="secondary" key={item.id} disabled={!!busy} onClick={() => {
        void action('打开暂存图片…', async () => setImage(await call<string | null>('chatImageRead', { ...input, messageId: item.id })))
      }}>{item.label} · {item.quality === 'original' ? '原图' : '仅缩略图'}</button>)}
    </details>}
    {image && tracking && <div className="chat-entry"><img src={image} alt="本批暂存图片" />
      <button className="secondary" onClick={() => setImage(null)}>关闭图片</button></div>}
    <div className="modal-actions">
      {automatic.phase === 'paused' && <button className="primary" disabled={!!busy} onClick={() => {
        void action('继续读取…', async () => setAutomatic(await call<ChatProgress>('chatAutoResume', input)))
      }}>继续读取</button>}
      {tracking ? <button className="secondary" disabled={!!busy} onClick={() => void action('停止并清理…', () => discard(true))}>停止并清理</button>
        : <button className="primary" onClick={() => { setAutomatic(null); setPreview(undefined); setCandidates(undefined) }}>返回</button>}
    </div>
  </Modal>

  return <Modal title={check ? '确认提交聊天记录' : '聊天记录'} busy={!!busy || !!recording} error={error} onClose={() => {
    void action('清理聊天暂存…', () => discard(true))
  }}>
    <Feedback text={busy || notice} />
    {check ? <>
      <p role="status">本批 {check.usable} 条含可用正文或图片，附 {check.images} 张画面。</p>
      <p>以下选中的内容将提交给当前登录的 Codex。更新已有成稿时，也会读取目标成稿供整理。</p>
      {check.issues.length > 0 && <ul className="workflow-issues">{check.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
      <div className="chat-messages">{check.entries.map(item => <section key={item.id} className="chat-entry">
        <strong>{item.at.replace('T', ' ')} · {item.sender} · {kinds[item.kind]}</strong>
        <pre>{item.text || '正文待补'}</pre>
        {item.url && <small>{item.url}</small>}
        {item.image && <img src={item.image} alt="将随本批提交的画面" loading="lazy" />}
      </section>)}</div>
      <div className="modal-actions">
        <button className="secondary" disabled={!!busy} onClick={() => setCheck(undefined)}>返回调整</button>
        <button className="primary" disabled={!!busy || !check.usable || blocked} onClick={() => {
          void action('提交聊天整理…', async () => {
            if (!await beforeSubmit()) throw new Error('请先保存当前成稿。')
            await call('chatSubmit', { ...input, token: check.token, allowPartial: check.issues.length > 0, instructions, target: target || undefined })
            onClose()
          })
        }}>{check.issues.length ? '确认缺口并提交' : '提交给 Codex'}</button>
      </div>
    </> : <>
      <div className="chat-scope">
        <label>平台<select value={scope.platform} disabled={!!preview || !!busy} onChange={e => setScope({ ...scope, platform: e.target.value as ChatScope['platform'] })}>
          <option value="qq">QQ</option><option value="wechat">微信</option>
        </select></label>
        <label>会话类型<select value={scope.kind} disabled={!!preview || !!busy} onChange={e => setScope({ ...scope, kind: e.target.value as ChatScope['kind'] })}>
          <option value="group">群聊</option><option value="private">私聊</option>
        </select></label>
      </div>
      <label>会话显示名<input value={scope.chat} disabled={!!preview || !!busy} maxLength={160} onChange={e => setScope({ ...scope, chat: e.target.value })} data-dialog-focus /></label>
      <div className="chat-scope">
        <label>开始日期<input type="date" value={scope.start} disabled={!!preview || !!busy} onChange={e => setScope({ ...scope, start: e.target.value })} /></label>
        <label>结束日期（单日可空）<input type="date" min={scope.start} value={scope.end} disabled={!!preview || !!busy} onChange={e => setScope({ ...scope, end: e.target.value })} /></label>
      </div>
      <label>自动整理成稿<select value={target} disabled={!!busy} onChange={e => setTarget(e.target.value)}><option value="">保存为新稿</option>
        {drafts.map(draft => <option value={draft.id} key={draft.id}>更新「{draft.title}」</option>)}
      </select></label>
      <label>本批整理要求<textarea rows={2} maxLength={8000} value={instructions} onChange={e => setInstructions(e.target.value)} /></label>
      <p>启动即授权本批读取与下载、客户端转写、访问公开链接并提交给当前 Codex。转写可能联网，客户端可能留下它自己的下载缓存。寻雁完成后清理暂存，只保留成稿。</p>
      <button className="primary" disabled={!!busy || !!recording || blocked || !scope.chat.trim() || !!preview?.messages.length}
        onClick={() => void action('启动自动读取…', async () => {
          if (!await beforeSubmit()) throw new Error('请先保存当前成稿。')
          const fromCandidate = candidates?.length === 1 && (!candidates[0].kind || candidates[0].kind === scope.kind)
          setAutomatic(await call<ChatProgress>('chatAutoStart', { ...input, scope: { ...scope, chat: scope.chat.trim(), end: scope.end || scope.start },
            fromCandidate, instructions, target: target || undefined }))
        })}>读取并整理</button>
      <div className="chat-actions">
        <button className="secondary" disabled={!!busy || !!recording || blocked || !scope.chat.trim()} onClick={() => {
          void action('查找客户端会话…', async () => {
            await begin()
            const rows = await call<ChatCandidate[]>('chatFind', input)
            setCandidates(rows)
            if (!rows.length) setNotice('未找到可识别的候选，请在官方客户端打开目标会话。')
          })
        }}>查找会话</button>
        <button className="secondary" disabled={!!busy || !!recording || blocked || !scope.chat.trim()} onClick={() => {
          void action('核对并读取当前会话…', () => read(false))
        }}>读取我已打开的会话</button>
        {preview && <button className="text-button" disabled={!!busy || !!recording} onClick={() => {
          void action('清理聊天暂存…', () => discard(false))
        }}>清理并重选</button>}
      </div>
      {candidates?.length ? <div className="workflow-issues">
        {candidates.map((candidate, index) => <p key={index}>{candidate.name} · {candidate.kind ? candidate.kind === 'group' ? '群聊' : '私聊' : '类型待核'}</p>)}
        {candidates.length === 1 && (!candidates[0].kind || candidates[0].kind === scope.kind)
          ? <button className="primary" disabled={!!busy} onClick={() => { void action('读取所选会话…', () => read(true)) }}>确认会话并读取</button>
          : <p>请先在客户端打开你要整理的会话。</p>}
      </div> : null}
      <details>
        <summary>手动补齐文字或导出</summary>
        <label>粘贴聊天记录<textarea rows={4} value={archive} maxLength={900000} onChange={e => setArchive(e.target.value)}
          placeholder={'2026-12-24 09:05 张三\n这是消息正文'} /></label>
        <div className="chat-actions">
          <button className="secondary" disabled={!!busy || !!recording || blocked || !archive.trim()} onClick={() => {
            void action('筛选粘贴记录…', async () => {
              await begin(); setPreview(await call<ChatPreview>('chatPaste', { ...input, text: archive })); setArchive('')
            })
          }}>筛选粘贴内容</button>
          <button className="secondary" disabled={!!busy || !!recording || blocked} onClick={() => {
            void action('导入可读文本…', async () => {
              await begin()
              const data = await call<ChatPreview | null>('chatImport', input)
              if (data) setPreview(data)
            })
          }}>导入 TXT</button>
          <button className="secondary" disabled={!!busy || !!recording || blocked} onClick={() => {
            void action('准备补充消息…', async () => { await begin(); setEditor(newItem(scope)) })
          }}>手动补一条</button>
        </div>
      </details>
      {!voice?.model && preview && <button className="text-button" disabled={!!busy || !voice?.engine} onClick={() => {
        const allowed = window.confirm('下载 Systran 的 Faster Whisper Small 模型以启用本机离线转写？仅下载模型文件。')
        if (allowed) void action('正在准备离线语音模型…', async () => setVoice(await call<typeof voice>('chatVoiceEnable')))
      }}>启用离线转写（下载模型）</button>}
      {editor && <form className="chat-entry" onSubmit={saveMessage}>
        <div className="chat-scope">
          <label>消息日期<input type="date" required value={editor.at.split('T')[0]} onChange={e => {
            const clock = editor.at.split('T')[1]
            setEditor({ ...editor, at: clock && e.target.value ? `${e.target.value}T${clock}` : e.target.value })
          }} /></label>
          <label>发送时间（未知可空）<input type="time" step={1} value={editor.at.split('T')[1] ?? ''} onChange={e => {
            const day = editor.at.split('T')[0]
            setEditor({ ...editor, at: e.target.value && day ? `${day}T${e.target.value}` : day })
          }} /></label>
        </div>
        <label>发送人<input required value={editor.sender} onChange={e => setEditor({ ...editor, sender: e.target.value })} maxLength={160} /></label>
        <label>类型<select value={editor.kind} onChange={e => setEditor({ ...editor, kind: e.target.value as MessageKind })}>
          {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label>消息文字<textarea rows={3} value={editor.text} maxLength={75000} onChange={e => setEditor({ ...editor, text: e.target.value })} /></label>
        {editor.kind === 'share' && <label>分享链接<input type="url" value={editor.url ?? ''} onChange={e => setEditor({ ...editor, url: e.target.value })} /></label>}
        {editor.kind === 'voice' && <>
          <label>可复制的转写<textarea rows={3} value={editor.transcript ?? ''} maxLength={75000} onChange={e => setEditor({ ...editor, transcript: e.target.value })} /></label>
          <label>语音时长（秒）<input type="number" min={1} max={120} step={1} value={editor.duration ?? ''} onChange={e => setEditor({
            ...editor, duration: e.target.value ? Number(e.target.value) : undefined,
          })} /></label>
        </>}
        <div className="chat-actions"><button type="button" className="secondary" onClick={() => setEditor(undefined)} disabled={!!busy}>取消修改</button>
          <button className="primary" disabled={!!busy}>保存消息</button></div>
      </form>}
      {preview && <>
        <p role="status">{platforms[preview.scope.platform]} · 选中 {selected.length} / {preview.messages.length} 条
          {preview.first && <> · {preview.first.replace('T', ' ')} 至 {preview.last?.replace('T', ' ')}</>}</p>
        {preview.issues.length > 0 && <ul className="workflow-issues">{preview.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
        <div className="chat-messages">{preview.messages.map(item => <section className="chat-entry" key={item.id}
          onPaste={event => pasteImage(event, item.id)}>
          <label className="switch"><input type="checkbox" checked={!excluded.includes(item.id)} disabled={!!busy || !!recording}
            onChange={e => setExcluded(current => e.target.checked ? current.filter(id => id !== item.id) : [...current, item.id])} />
          <strong>{chatTime(item).replace('T', ' ')} · {item.sender} · {kinds[item.kind]}</strong></label>
          <pre>{item.transcript || item.text}</pre>
          {item.attachment && <small>{item.attachment}</small>}
          {item.hasImage && <button className="text-button" disabled={!!busy} onClick={() => {
            void action('打开暂存图片…', async () => setImage(await call<string | null>('chatImageRead', { ...input, messageId: item.id })))
          }}>查看图片{item.imageQuality === 'thumbnail' ? '（仅截图）' : ''}</button>}
          {item.issue && <Feedback text={item.issue} />}
          <div className="chat-actions">
            <button className="text-button" disabled={!!busy || !!recording} onClick={() => setEditor(item)}>更正</button>
            {item.kind !== 'text' && <button className="text-button" disabled={!!busy || !!recording} onClick={() => {
              void action('读取补充文件…', async () => {
                const data = await call<ChatPreview | null>('chatAttach', { ...input, messageId: item.id })
                if (data) setPreview(data)
              })
            }}>补充本机文件</button>}
            {item.kind === 'voice' && voice?.model && !recording && <button className="text-button" disabled={!!busy || !item.duration} onClick={() => {
              void action('核对客户端并准备采集…', async () => {
                if (!window.confirm('按下确认后只播放这一条语音。若客户端同时播放其他声音，请丢弃本次采集。')) return
                await call('chatCaptureStart', { ...input, messageId: item.id })
                setRecording(item.id); setNotice('现在在客户端播放这一条语音，播完后返回处理。')
              })
            }}>准备逐条播放</button>}
            {recording === item.id && <>{[true, false].map(use => <button key={String(use)} className="secondary" disabled={!!busy}
              onClick={() => { void action(use ? '本机转写…' : '丢弃采集…', async () => {
                try { setPreview(await call<ChatPreview>('chatCaptureEnd', { ...input, use })) }
                finally { setRecording('') }
              }) }}>{use ? '播完，开始转写' : '丢弃采集'}</button>)}</>}
          </div>
        </section>)}</div>
        {image && <div className="chat-entry"><img src={image} alt="本批暂存图片" />
          <button className="secondary" onClick={() => setImage(null)}>关闭图片</button></div>}
        <div className="modal-actions">
          <button className="primary" disabled={!selected.length || !!busy || !!recording || blocked} onClick={() => {
            void action('读取所选内容并预览…', async () => {
              setCheck(await call<ChatCheck>('chatCheck', { ...input, ids: selected.map(item => item.id) }))
            })
          }}>预览所选内容</button>
        </div>
      </>}
    </>}
  </Modal>
}
