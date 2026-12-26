import { useEffect, useState } from 'react'
import type { DraftReview, Material, MaterialPreview } from '../shared/types'
import { call, message } from './api'
import { Feedback, LoadingLines, Modal } from './Controls'

export function MaterialDialog({ projectId, item, selected, onSelection, onInsert, onClose }: {
  projectId: string; item: Material; selected: number[]; onSelection: (ids: number[]) => void; onInsert?: () => void; onClose: () => void
}) {
  const [details, setDetails] = useState<MaterialPreview>()
  const [title, setTitle] = useState(item.title)
  const [note, setNote] = useState(item.note)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const args = { projectId, materialId: item.id }
  const office = item.kind === 'file' && /\.(xlsx|pptx)$/i.test(item.content)
  async function operate(work: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await work() } catch (issue) { setError(message(issue)) }
    finally { setBusy(false) }
  }
  function load(visuals: boolean) {
    return operate(async () => {
      const result = await call<MaterialPreview>('materialPreview', { ...args, visuals })
      setDetails(result)
      if (!visuals) setText(result.text)
    })
  }
  useEffect(() => { void load(false) }, [])
  return <Modal title="材料检查" busy={busy && !!details} error={error} onClose={onClose}>
    <label>标题<input data-dialog-focus value={title} maxLength={160} onChange={event => setTitle(event.target.value)} /></label>
    <label>备注<textarea rows={2} value={note} maxLength={5000} onChange={event => setNote(event.target.value)} /></label>
    {busy && <LoadingLines label="正在读取材料" />}
    {details && <>
      {details.issues.length > 0 && <ul className="workflow-issues">{details.issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
      <label>提取文字<textarea rows={7} value={text} maxLength={300000} onChange={event => setText(event.target.value)} /></label>
      {details.visuals.length > 0 && <div className="material-visuals">
        {details.visuals.map(visual => <figure key={visual.index}>
          <img src={visual.image} alt={visual.label} loading="lazy" />
          {office ? <label className="switch"><input type="checkbox" checked={selected.includes(visual.index)}
            disabled={!selected.includes(visual.index) && selected.length >= 12}
            onChange={event => onSelection(event.target.checked ? [...selected, visual.index] : selected.filter(id => id !== visual.index))} />附上 {visual.label}</label>
            : <figcaption>{visual.label}</figcaption>}
        </figure>)}
      </div>}
    </>}
    {office && <button className="secondary" disabled={busy} onClick={() => { void load(true) }}>读取 Office 画面</button>}
    {onInsert && <button className="secondary" disabled={busy} onClick={onInsert}>插入图片到当前成稿</button>}
    {confirmRemove && <Feedback text="确认移除该材料？已成稿内容会保留。" />}
    <div className="modal-actions">
      <button className="secondary" disabled={busy} onClick={() => {
        if (!confirmRemove) setConfirmRemove(true)
        else void operate(async () => { await call('removeMaterial', args); onClose() })
      }}>{confirmRemove ? '确认移除' : '移除材料'}</button>
      {confirmRemove && <button className="secondary" onClick={() => setConfirmRemove(false)}>继续保留</button>}
      <button className="primary" disabled={busy || !title.trim()} onClick={() => {
        void operate(async () => {
          await call('editMaterial', { ...args, title, note, text: details?.text === text ? undefined : text })
          onClose()
        })
      }}>保存材料</button>
    </div>
  </Modal>
}

function ChangeText({ before, after }: { before: string; after: string }) {
  const oldLines = before.split('\n')
  const newLines = after.split('\n')
  let start = 0
  while (start < Math.min(oldLines.length, newLines.length) && oldLines[start] === newLines[start]) start++
  let end = 0
  while (end < Math.min(oldLines.length, newLines.length) - start && oldLines.at(-end - 1) === newLines.at(-end - 1)) end++
  if (start === oldLines.length && start === newLines.length) return <p>正文未变动。</p>
  return <div className="review-diff">
    <div><strong>当前稿 · 改动范围</strong><pre>{oldLines.slice(start, oldLines.length - end).join('\n') || '（无）'}</pre></div>
    <div><strong>候选稿 · 改动范围</strong><pre>{newLines.slice(start, newLines.length - end).join('\n') || '（无）'}</pre></div>
  </div>
}

export function ReviewDialog({ reviews, stale, busy, error, privateChat, onClose, onApply, onRestart }: {
  reviews: DraftReview[]; stale: boolean; busy: boolean; error: string; onClose: () => void;
  onApply: (ids: string[]) => void; onRestart: () => void; privateChat?: boolean
}) {
  const [ids, setIds] = useState<string[]>([])
  return <Modal title={privateChat ? '审阅聊天成稿' : '审阅旧稿更新'} onClose={onClose} busy={busy} error={error}>
    {stale && <Feedback text="当前稿已有改动。可返回材料检查并重新整理。" error />}
    <label className="switch"><input type="checkbox" checked={ids.length === reviews.length} disabled={busy || stale}
      onChange={event => setIds(event.target.checked ? reviews.map(item => item.id) : [])} />接受全部更新</label>
    {reviews.map(item => <section key={item.id} className="review-item">
      <label className="switch"><input type="checkbox" checked={ids.includes(item.id)} disabled={busy || stale}
        onChange={event => setIds(event.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id))} />{item.title}</label>
      {!item.isNew && item.previousTitle !== item.title && <p>原题名：{item.previousTitle}</p>}
      {item.isNew ? <div className="chat-entry"><pre>{item.body}</pre></div> : <ChangeText before={item.previousBody} after={item.body} />}
    </section>)}
    <div className="modal-actions">
      <button className="secondary" disabled={busy} onClick={() => onApply([])}>跳过全部</button>
      {stale ? <button className="primary" disabled={busy} onClick={onRestart}>重新准备本批</button>
        : <button className="primary" disabled={busy || !ids.length} onClick={() => onApply(ids)}>写回所选 {ids.length} 份</button>}
    </div>
  </Modal>
}
