import { createRoot } from 'react-dom/client'
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { activeStates, modes, type BatchCheck, type Draft, type DraftReview, type Material, type Mode, type Project, type RunState, type Settings, type Todo, type Workspace } from '../shared/types'
import { call, message } from './api'
import { Feedback, Icon, LoadingLines, Modal } from './Controls'
import { MaterialDialog, ReviewDialog } from './Workflow'
import { ChatDialog } from './ChatDialog'
import './style.css'

const RichEditor = lazy(() => import('./Editor'))
const railQuery = window.matchMedia('(max-width: 1090px)')
const emptyComposer = { kind: 'text' as 'text' | 'link', text: '', link: '', note: '', instructions: '', target: '',
  visuals: {} as Record<string, number[]> }
const runLabels: Record<RunState, string> = {
  planning: '正在整理提纲', waiting: '提纲待确认', running: '正在生成成稿', reviewing: '旧稿待确认', cancelling: '正在取消整理',
  done: '整理完成', failed: '整理失败', cancelled: '已取消整理', interrupted: '整理已中断',
}
type ExportFormat = 'md' | 'docx' | 'pdf'
type ExportResult = { title: string; destination?: string; error?: string }
const timeLabel = (time: number) => new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
const todayLabel = () => new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })

function Brand({ small = false }: { small?: boolean }) {
  return <div className={'brand ' + (small ? 'brand-small' : '')}>
    <span className="brand-mark" aria-hidden="true"><svg viewBox="0 0 38 38" fill="none">
      <path d="M5 25.5 19.5 13 21 18l12-8-7 13-8.5 1-5.5 5v-5L5 25.5Z" fill="currentColor"/>
      <path d="m22 27.5 5.5-1.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
    </svg></span><span>{small ? '待办' : '寻雁'}</span>
  </div>
}

function WorkspaceWindow() {
  const [projects, setProjects] = useState<Project[]>([])
  const [projectsLoading, setProjectsLoading] = useState(true)
  const [workspace, setWorkspace] = useState<Workspace>()
  const projectRef = useRef('')
  const projectRequest = useRef(0)
  const [projectLoading, setProjectLoading] = useState('')
  const [mode, setMode] = useState<Mode>('library')
  const [draft, setDraft] = useState<Draft>()
  const [editorSource, setEditorSource] = useState('')
  const draftRef = useRef<Draft | undefined>(undefined)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveIssue, setSaveIssue] = useState('')
  const changed = useRef(false)
  const pendingSave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const inFlight = useRef<Promise<boolean> | undefined>(undefined)
  const [sidebar, setSidebar] = useState(true)
  const [compact, setCompact] = useState(railQuery.matches)
  const [drawer, setDrawer] = useState(false)
  const rail = useRef<HTMLDialogElement>(null)
  const railTrigger = useRef<HTMLButtonElement>(null)
  const activeTab = useRef<HTMLButtonElement>(null)
  const [sideTab, setSideTab] = useState<'materials' | 'activity'>('materials')
  const [markdown, setMarkdown] = useState(false)
  const [newProject, setNewProject] = useState<Mode>()
  const [newTitle, setNewTitle] = useState('')
  const [composers, setComposers] = useState<Record<string, typeof emptyComposer>>({})
  const [materialBusy, setMaterialBusy] = useState('')
  const [railError, setRailError] = useState('')
  const [checked, setChecked] = useState<Record<string, boolean>>({})
  const [settings, setSettings] = useState<Settings>()
  const [status, setStatus] = useState('')
  const [externalRunning, setExternalRunning] = useState(false)
  const exportMenu = useRef<HTMLDivElement>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [targetText, setTargetText] = useState('')
  const [targetPosition, setTargetPosition] = useState<number>()
  const [actionBusy, setActionBusy] = useState(false)
  const [draftBusy, setDraftBusy] = useState(false)
  const [modalBusy, setModalBusy] = useState(false)
  const [materialDetail, setMaterialDetail] = useState<Material>()
  const [chatOpen, setChatOpen] = useState(false)
  const [batch, setBatch] = useState<{ result: BatchCheck; projectId: string; ids: string[]; instructions: string; target: string }>()
  const submittedPrompts = useRef<Record<string, string>>({})
  const [prompt, setPrompt] = useState<string>()
  const [reviews, setReviews] = useState<DraftReview[]>()
  const [reviewError, setReviewError] = useState('')
  const [reviewStale, setReviewStale] = useState(false)
  const [exportResults, setExportResults] = useState<ExportResult[]>()

  const railOpen = compact ? drawer : sidebar
  function toggleRail(open: boolean) {
    if (compact) setDrawer(open)
    else setSidebar(open)
  }

  useEffect(() => {
    const resize = () => { setCompact(railQuery.matches); setDrawer(false) }
    railQuery.addEventListener('change', resize)
    return () => railQuery.removeEventListener('change', resize)
  }, [])

  useLayoutEffect(() => {
    const panel = rail.current!
    if (!railOpen) return
    if (compact) panel.showModal()
    else panel.setAttribute('open', '')
    return () => { if (compact) panel.close(); else panel.removeAttribute('open') }
  }, [railOpen, compact])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 5500)
    return () => clearTimeout(timer)
  }, [notice])

  function putDraft(value: Draft | undefined, showInEditor = true) {
    const previous = draftRef.current
    draftRef.current = value
    setDraft(value)
    if (showInEditor && (value?.id !== previous?.id || value?.body !== previous?.body)) setEditorSource(value?.body ?? '')
  }
  const showError = (error: unknown) => setError(message(error))
  async function safe<T>(operation: () => Promise<T>) {
    setError('')
    try { return await operation() } catch (problem) { showError(problem); return undefined }
  }
  async function listProjects() { setProjects(await call<Project[]>('projects')) }

  async function modalAction(operation: () => Promise<unknown>) {
    setModalBusy(true)
    await safe(operation)
    setModalBusy(false)
  }

  async function refresh(id = projectRef.current) {
    if (!id) return
    const value = await call<Workspace>('workspace', { projectId: id })
    if (projectRef.current !== id) return
    setWorkspace(value)
    if (draftRef.current) {
      const latest = value.documents.find(item => item.id === draftRef.current?.id)
      if (latest && !changed.current && !inFlight.current && latest.revision >= draftRef.current.revision) putDraft(latest)
    } else if (!draftRef.current && value.documents.length) putDraft(value.documents[0])
  }

  async function flush(): Promise<boolean> {
    clearTimeout(pendingSave.current)
    if (inFlight.current) { if (!await inFlight.current) return false }
    if (!changed.current || !draftRef.current) return true
    const projectId = projectRef.current
    const snapshot = draftRef.current
    changed.current = false
    const work = (async () => {
      try {
        if (!snapshot.title.trim()) throw new Error('请填写成稿标题后重试。')
        const saved = await call<Draft>('updateDraft', {
          projectId, docId: snapshot.id, revision: snapshot.revision, title: snapshot.title, body: snapshot.body,
        })
        if (draftRef.current?.id === saved.id) {
          putDraft(changed.current ? { ...draftRef.current, revision: saved.revision } : saved, false)
        }
        if (!changed.current) {
          await call('editing', { projectId, docId: snapshot.id, active: false })
          setSaving(false)
          setSaveIssue('')
        }
        return true
      } catch (problem) {
        changed.current = true
        setSaving(false)
        setSaveIssue(message(problem))
        return false
      }
    })()
    inFlight.current = work
    const success = await work
    inFlight.current = undefined
    if (success && changed.current) return flush()
    return success
  }

  function edit(patch: Partial<Pick<Draft, 'title' | 'body'>>) {
    if (!draftRef.current || draftRef.current.lock) return
    if (!changed.current) void call('editing', { projectId: projectRef.current, docId: draftRef.current.id, active: true }).catch(showError)
    changed.current = true
    putDraft({ ...draftRef.current, ...patch }, false)
    setSaving(true)
    clearTimeout(pendingSave.current)
    pendingSave.current = setTimeout(() => { void flush() }, 330)
  }

  async function chooseProject(id: string, documentId?: string) {
    const request = ++projectRequest.current
    if (!await flush()) return false
    if (request !== projectRequest.current) return false
    if (id !== projectRef.current) setProjectLoading(id)
    try {
      const data = await call<Workspace>('workspace', { projectId: id })
      if (request !== projectRequest.current) return false
      if (id !== projectRef.current) {
        setChecked({})
        setSideTab('materials')
        setRailError('')
      }
      projectRef.current = id
      setTargetText('')
      setTargetPosition(undefined)
      setMode(data.project.mode)
      setWorkspace(data)
      putDraft(data.documents.find(doc => doc.id === documentId) ?? data.documents[0])
      setNotice('')
      return true
    } finally {
      if (request === projectRequest.current) setProjectLoading('')
    }
  }

  useEffect(() => {
    void listProjects().catch(showError).finally(() => setProjectsLoading(false))
    const remove = window.xunyan.onChange(change => {
      if (change.areas.length === 1 && change.areas[0] === 'activity') void listProjects().catch(showError)
      if (change.projectId === projectRef.current) void refresh().catch(showError)
    })
    const removeTarget = window.xunyan.onTarget(target => {
      setDrawer(false)
      void safe(async () => {
        if (!await chooseProject(target.projectId, target.docId) || !target.todoId) return
        const todos = await call<Todo[]>('todos', { projectId: target.projectId })
        const found = todos.find(item => item.id === target.todoId)
        if (found && found.revision === draftRef.current?.revision) {
          setMarkdown(false); setTargetText(found.title); setTargetPosition(found.position)
        }
      })
    })
    const onBlur = () => { void flush() }
    window.addEventListener('blur', onBlur)
    return () => { remove(); removeTarget(); window.removeEventListener('blur', onBlur) }
  }, [])

  useLayoutEffect(() => {
    activeTab.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [draft?.id, workspace?.documents.length])

  async function createProject(event: FormEvent, choosePath: boolean) {
    event.preventDefault()
    if (!newProject || !newTitle.trim() || modalBusy) return
    await modalAction(async () => {
      const project = await call<Project | null>(choosePath ? 'createProjectAt' : 'createProject', { name: newTitle, mode: newProject })
      if (project) {
        setNewProject(undefined)
        setNewTitle('')
        await chooseProject(project.id)
      }
    })
  }

  async function addDraft() {
    if (!workspace || draftBusy || projectLoading) return
    const projectId = workspace.project.id
    setDraftBusy(true)
    await safe(async () => {
      if (!await flush()) return
      const doc = await call<Draft>('createDraft', { projectId, title: '未命名成稿', body: '' })
      if (projectRef.current !== projectId) return
      putDraft(doc)
      setTargetText('')
      setTargetPosition(undefined)
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.document-title')?.select())
    })
    setDraftBusy(false)
  }

  const current = workspace?.project
  const composer = composers[current?.id ?? ''] ?? emptyComposer
  const material = composer[composer.kind]
  function changeComposer(patch: Partial<typeof emptyComposer>, id = current?.id) {
    if (!id) return
    setComposers(values => ({ ...values, [id]: { ...values[id] ?? emptyComposer, ...patch } }))
  }

  async function addToRail(label: string, operation: () => Promise<unknown>) {
    setRailError('')
    setMaterialBusy(label)
    try { await operation() } catch (issue) { setRailError(message(issue)) }
    finally { setMaterialBusy('') }
  }

  async function addMaterial(event: FormEvent) {
    event.preventDefault()
    if (!current || !material.trim() || materialBusy) return
    const projectId = current.id
    await addToRail('加入中…', async () => {
      if (composer.kind === 'link') await call('addLink', { projectId, url: material.trim(), note: composer.note })
      else await call('addText', { projectId, title: material.trim().split('\n')[0].slice(0, 62), content: material })
      changeComposer(composer.kind === 'link' ? { link: '', note: '' } : { text: '' }, projectId)
    })
  }

  async function pasteScreenshot(event: React.ClipboardEvent) {
    const file = [...event.clipboardData.files].find(item => item.type.startsWith('image/'))
    if (!file || !current || materialBusy) return
    event.preventDefault()
    const projectId = current.id
    await addToRail('加入截图…', async () => {
      const image = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
      })
      await call('addImage', { projectId, image })
    })
  }

  const run = workspace?.run
  const busy = Boolean(run && activeStates.has(run.state))
  const selections = workspace?.materials.filter(item => checked[item.id] ?? !item.used) ?? []
  async function addAttachments(command: 'addFiles' | 'addDropped', paths?: string[]) {
    if (!current || materialBusy) return
    await addToRail('添加附件…', async () => {
      const result = await call<{ errors: string[] }>(command, { projectId: current.id, paths })
      if (result.errors.length) setRailError(result.errors.join('\n'))
    })
  }

  function restoreBatch() {
    if (!run || !workspace) return
    setChecked(Object.fromEntries(workspace.materials.map(item => [item.id, run.materialIds.includes(item.id)])))
    const instructions = submittedPrompts.current[run.id]
    if (instructions !== undefined && !composer.instructions) changeComposer({ instructions })
  }

  async function submit() {
    if (!current || actionBusy) return
    setActionBusy(true)
    setRailError('')
    try {
      const ids = selections.map(item => item.id)
      if (await flush()) {
        const result = await call<BatchCheck>('checkBatch', { projectId: current.id, materialIds: ids, choices: composer.visuals })
        if (projectRef.current === current.id) setBatch({ result, projectId: current.id, ids, instructions: composer.instructions, target: composer.target })
      }
    } catch (issue) { setRailError(message(issue)) }
    setActionBusy(false)
  }

  async function sendBatch() {
    if (!batch || actionBusy) return
    setActionBusy(true)
    setError('')
    try {
      if (!await flush()) return
      const sent = await call<{ id: string }>('submitChecked', { projectId: batch.projectId, materialIds: batch.ids,
        instructions: batch.instructions, target: batch.target || undefined, token: batch.result.token, allowPartial: batch.result.issues.length > 0 })
      submittedPrompts.current[sent.id] = batch.instructions
      changeComposer({ instructions: '' }, batch.projectId)
      setBatch(undefined)
    } catch (issue) { setError(message(issue)) }
    finally { setActionBusy(false) }
  }

  async function applyReview(accept: string[], restart = false) {
    if (!current || !run || actionBusy) return
    setActionBusy(true)
    setReviewError('')
    try {
      if (accept.length && !await flush()) return
      if (restart && run.privateChat) {
        await call('chatResetReview', { projectId: current.id, runId: run.id })
        setChatOpen(true)
      } else await call('completeReview', { projectId: current.id, runId: run.id, accept })
      setReviews(undefined)
      if (restart && !run.privateChat) restoreBatch()
    } catch (issue) {
      setReviewError(message(issue))
      setReviewStale(issue instanceof Error && 'code' in issue && issue.code === 'STALE')
    } finally { setActionBusy(false) }
  }

  async function exportFile(format: ExportFormat, choosePath: boolean, all = false) {
    if (!current || (!all && !draft) || exporting) return
    exportMenu.current?.hidePopover()
    setExporting(true)
    if (await flush()) {
      if (all) {
        const result = await safe(() => call<ExportResult[] | null>('exportProject', { projectId: current.id, format }))
        if (result) setExportResults(result)
      } else {
        const result = await safe(() => call<string | null>('export', { projectId: current.id, docId: draft!.id, format, choosePath }))
        if (result) setNotice('已导出 · ' + result)
      }
    }
    setExporting(false)
  }

  function openProjectForm(kind: Mode) { setError(''); setNewProject(kind) }
  function closeRail() {
    toggleRail(false)
    if (!compact) railTrigger.current?.focus()
  }

  async function runAction(command: 'confirm' | 'cancel') {
    if (!run || !current || actionBusy) return
    setActionBusy(true)
    setRailError('')
    try {
      if (command === 'cancel' || await flush()) await call(command, { projectId: current.id, runId: run.id })
    } catch (issue) { setRailError(message(issue)) }
    setActionBusy(false)
  }

  return <div className={'workspace' + (railOpen && !compact ? ' with-rail' : '')}>
    <nav className="navigation" aria-label="项目导航">
      <div className="nav-head"><Brand /><button className="icon-button dark" aria-label="新建项目" title="新建项目" onClick={() => openProjectForm(mode)}><Icon name="plus" /></button></div>
      <div className="nav-body" aria-busy={projectsLoading}>
        {(Object.keys(modes) as Mode[]).map(kind => {
          const group = projects.filter(item => item.mode === kind)
          return <section className="nav-group" key={kind}>
            <button className={'nav-mode ' + (kind === mode ? 'mode-active' : '')} aria-expanded={kind === mode} aria-controls={'projects-' + kind}
              onClick={() => setMode(kind)}>
              <Icon name={kind} /><span>{modes[kind]}</span>{!projectsLoading && <small className="nav-count">{group.length}</small>}
            </button>
            <div className="project-list" id={'projects-' + kind} hidden={kind !== mode}>
              {projectsLoading ? <LoadingLines label="正在读取项目" /> : group.map(item => <button key={item.id}
                className={'project-item ' + (item.id === current?.id ? 'project-active' : '')} aria-current={item.id === current?.id ? 'page' : undefined}
                aria-busy={item.id === projectLoading} title={item.name}
                onClick={() => { if (item.id !== current?.id) void safe(() => chooseProject(item.id)) }}><i /><span>{item.name}</span></button>)}
              <button className="project-add" onClick={() => openProjectForm(kind)}><Icon name="plus" />新建项目<span className="sr-only">（{modes[kind]}）</span></button>
            </div>
          </section>
        })}
      </div>
      <div className="nav-footer">
        <button onClick={() => { void safe(() => call('showTodos')) }}><Icon name="actions" />待办小窗</button>
        <button onClick={() => { void safe(async () => {
          setStatus('')
          const [currentSettings, connected] = await Promise.all([call<Settings>('settings'), call<boolean>('connectionStatus')])
          setSettings(currentSettings); setExternalRunning(connected)
        }) }}><Icon name="settings" />设置与连接</button>
      </div>
    </nav>
    <main className="center">
      <header className="top-bar">
        <div className="breadcrumbs"><span>{modes[current?.mode ?? mode]}</span>{current && <><i aria-hidden="true">/</i><strong title={current.name}>{current.name}</strong></>}</div>
        <div className="top-actions">
          {draft && <div className="export-anchor">
            <button className="secondary" popoverTarget="export-options" aria-expanded={exportOpen} disabled={exporting || !!projectLoading}>
              {exporting ? '导出中…' : '导出'} <Icon name="down" />
            </button>
            <div ref={exportMenu} id="export-options" className="floating-menu" popover="auto" role="group" aria-label="导出格式"
              onToggle={event => setExportOpen(event.newState === 'open')}>
              <button onClick={() => { void exportFile(current?.mode === 'share' ? 'docx' : 'md', false) }}>导出到项目目录</button>
              <button onClick={() => { void exportFile('md', true) }}>另存 Markdown</button>
              <button onClick={() => { void exportFile('docx', true) }}>另存 Word</button>
              <button onClick={() => { void exportFile('pdf', true) }}>另存 PDF</button>
              <hr />
              <button onClick={() => { void exportFile('md', true, true) }}>整项目 · Markdown</button>
              <button onClick={() => { void exportFile('docx', true, true) }}>整项目 · Word</button>
              <button onClick={() => { void exportFile('pdf', true, true) }}>整项目 · PDF</button>
            </div>
          </div>}
          <button ref={railTrigger} className={'secondary rail-toggle ' + (railOpen ? 'selected' : '')} title="展开或收起材料栏"
            aria-label="展开或收起材料栏" aria-expanded={railOpen} aria-controls="material-panel" onClick={() => toggleRail(!railOpen)}>
            <Icon name="rail" /><span>材料栏</span>
          </button>
        </div>
      </header>
      {!newProject && !settings && <Feedback text={error} error onClose={() => setError('')} />}
      {notice && <div className="toast"><Feedback text={notice} onClose={() => setNotice('')} /></div>}
      {current && !projectLoading && <div className="documents-tabs">
        <div className="document-tab-list" role="group" aria-label="项目成稿">
          {workspace?.documents.map(doc => <button key={doc.id} className={draft?.id === doc.id ? 'active' : ''} aria-current={draft?.id === doc.id ? 'true' : undefined}
            ref={draft?.id === doc.id ? activeTab : undefined}
            onClick={() => {
              if (draft?.id === doc.id) return
              void safe(async () => { if (await flush() && projectRef.current === current.id) { putDraft(doc); setTargetText(''); setTargetPosition(undefined) } })
            }} title={doc.title}>{doc.lock && <Icon name="clock" />}<span>{draft?.id === doc.id ? draft.title || '未命名成稿' : doc.title}</span></button>)}
        </div>
        <button className="icon-button add-tab" aria-label="新增成稿" title="新增成稿" disabled={draftBusy} onClick={() => { void addDraft() }}><Icon name="plus" /></button>
      </div>}
      <div className="document-scroll" key={draft?.id ?? current?.id ?? 'home'}>
        {projectLoading || projectsLoading ? <div className="paper paper-loading"><LoadingLines label="正在读取工作区" /></div>
          : !draft ? <div className="paper empty-center">
            <div className="empty-content">
              <Icon name={current?.mode ?? mode} />
              <h1>{current ? current.name : '从一个项目开始'}</h1>
              <p>{current ? '添加材料，交给 Codex 整理，或先写一份成稿。' : '把同一个专题的资料、待办和成稿放在项目里。'}</p>
              <div className="empty-actions">
                <button className="primary" disabled={draftBusy} onClick={() => current ? void addDraft() : openProjectForm(mode)}><Icon name="plus" />{current ? '新建成稿' : '新建项目'}</button>
                {current && !railOpen && <button className="secondary" onClick={() => toggleRail(true)}>添加材料</button>}
              </div>
            </div>
          </div> : <article className="paper">
            <div className="paper-meta">
              <div className="save-status">
                <span className={'paper-status' + (saveIssue && !saving ? ' failed' : saving || draft.lock ? ' pending' : '')} role="status">
                  <i />{saving ? '正在保存…' : saveIssue ? '成稿未保存' : draft.lock ? 'Codex 正在更新' : '已保存到项目'}
                </span>
                {saveIssue && !saving && <button className="text-button" onClick={() => { setSaving(true); void flush() }}>重试保存</button>}
              </div>
              <div className="segmented" role="group" aria-label="编辑模式">
                <button aria-pressed={!markdown} onClick={() => { if (markdown) { setEditorSource(draft.body); setMarkdown(false) } }}>可视化</button>
                <button aria-pressed={markdown} onClick={() => setMarkdown(true)}>Markdown</button>
              </div>
            </div>
            {saveIssue && <Feedback text={saveIssue} error />}
            {targetText && <div className="task-location" role="status">定位到待办 · {targetText}</div>}
            <textarea className="document-title" aria-label="成稿标题" rows={1} value={draft.title} readOnly={!!draft.lock}
              onChange={event => edit({ title: event.target.value.replace(/\r?\n/g, ' ') })} maxLength={160} placeholder="成稿标题" />
            {markdown ? <textarea className="markdown-editor" aria-label="Markdown 成稿" value={draft.body} readOnly={!!draft.lock}
              onChange={event => edit({ body: event.target.value })} placeholder="开始写正文…" spellCheck={false} />
              : <Suspense fallback={<LoadingLines label="正在打开编辑器" />}>
                <RichEditor key={draft.id} projectId={current!.id} value={editorSource} empty={!draft.body.trim()} locked={!!draft.lock} highlight={targetPosition} onChange={body => edit({ body })}
                  onError={issue => { setError('可视化编辑器未能打开。' + message(issue)); setMarkdown(true) }} />
              </Suspense>}
          </article>}
      </div>
    </main>
    <dialog ref={rail} id="material-panel" className={'material-rail' + (compact ? ' drawer' : '')} role={compact ? undefined : 'complementary'} aria-labelledby="rail-title"
      onCancel={event => { event.preventDefault(); closeRail() }}
      onClick={event => { if (compact && event.target === event.currentTarget) closeRail() }}>
      <div className="rail-shell">
        <header className="rail-head"><h2 id="rail-title">项目材料</h2><button className="icon-button" title="收起材料栏" aria-label="收起材料栏" onClick={closeRail}><Icon name="close" /></button></header>
        {current && !projectLoading && <div className="rail-tabs" role="group" aria-label="项目材料与记录">
          <button aria-pressed={sideTab === 'materials'} onClick={() => setSideTab('materials')}>材料 <span>{workspace.materials.length}</span></button>
          <button aria-pressed={sideTab === 'activity'} onClick={() => setSideTab('activity')}>操作记录</button>
        </div>}
        {projectLoading ? <LoadingLines label="正在读取项目材料" /> : !current ? <p className="rail-empty">新建项目后，可在这里添加文字、链接或附件。</p> : <>
          <Feedback text={railError} error onClose={() => setRailError('')} />
          <div className="activity-list" hidden={sideTab !== 'activity'}>
            {workspace.activity.length ? workspace.activity.map(event => <div className="activity-row" key={event.id}>
              <i /><div><strong>{event.actor}</strong><span>{event.label}</span></div><time dateTime={new Date(event.time).toISOString()} title={new Date(event.time).toLocaleString('zh-CN')}>{timeLabel(event.time)}</time>
            </div>) : <p className="rail-empty">这里会显示项目编辑与 Codex 整理记录。</p>}
          </div>
          <div className="rail-content" hidden={sideTab !== 'materials'} onPaste={pasteScreenshot} key={current.id}
            onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }}
            onDrop={event => {
              if (!event.dataTransfer.files.length) return
              event.preventDefault()
              const paths = window.xunyan.dropPaths([...event.dataTransfer.files]).slice(0, 80)
              if (paths.length) void addAttachments('addDropped', paths)
            }}>
            {run && <section className={'run-card state-' + run.state}>
              <div className="run-heading" role="status"><strong>{runLabels[run.state]}</strong>{busy && <span className="status-dot" />}</div>
              <p>{run.state === 'failed' && /^spawn .+ ENOENT$/.test(run.detail) ? '找不到 Codex 命令。请在「设置与连接」核对命令或路径。' : run.detail}</p>
              {run.state === 'waiting' && <><div className="outline">{run.outline}</div><p>{run.example}</p></>}
              {run.state === 'reviewing' ? <button className="primary" disabled={actionBusy} onClick={() => {
                void safe(async () => { setReviewError(''); setReviewStale(false); setReviews(await call<DraftReview[]>('review', { projectId: current.id, runId: run.id })) })
              }}>审阅更新</button> : busy && <div className="run-actions">
                {run.state === 'waiting' && <button className="primary" disabled={actionBusy} onClick={() => { void runAction('confirm') }}>确认并生成</button>}
                <button className="text-button" disabled={actionBusy || run.state === 'cancelling'} onClick={() => { void runAction('cancel') }}>
                  {run.state === 'cancelling' ? '正在取消…' : '取消本次整理'}
                </button>
              </div>}
              {['failed', 'interrupted', 'cancelled'].includes(run.state) &&
                <button className="secondary" onClick={() => run.privateChat ? setChatOpen(true) : restoreBatch()}>
                  {run.privateChat ? '打开聊天记录' : '恢复本批选择'}</button>}
            </section>}
            <form className="composer" onSubmit={addMaterial} aria-busy={!!materialBusy}>
              <div className="composer-modes" role="group" aria-label="添加材料方式">
                <button type="button" aria-pressed={composer.kind === 'text'} disabled={!!materialBusy} onClick={() => changeComposer({ kind: 'text' })}>文字</button>
                <button type="button" aria-pressed={composer.kind === 'link'} disabled={!!materialBusy} onClick={() => changeComposer({ kind: 'link' })}>链接</button>
                <button type="button" disabled={!!materialBusy || busy} onClick={() => setChatOpen(true)}>聊天记录</button>
                <button type="button" className="attachment-button" disabled={!!materialBusy}
                  onClick={() => { void addAttachments('addFiles') }}><Icon name="plus" />附件</button>
              </div>
              {composer.kind === 'link' ? <>
                <input type="url" className="small-input" value={material} readOnly={!!materialBusy} onChange={event => changeComposer({ link: event.target.value })}
                  placeholder="粘贴公开网页链接" aria-label="公开链接" />
                <input className="small-input" value={composer.note} readOnly={!!materialBusy} onChange={event => changeComposer({ note: event.target.value })}
                  placeholder="链接备注（可选）" aria-label="链接备注" />
              </> : <textarea aria-label="材料文字" value={material} readOnly={!!materialBusy} onChange={event => changeComposer({ text: event.target.value })}
                placeholder="粘贴文字或截图" rows={3} />}
              <button type="submit" className="secondary" disabled={!!materialBusy || !material.trim()}>{materialBusy || '加入材料'}</button>
            </form>
            {workspace.materials.length ? <div className="material-list" role="group" aria-label="选择要提交的材料">
              {workspace.materials.map(item => <div className="material-row" key={item.id} title={item.title}>
                <input type="checkbox" aria-label={'选择 ' + item.title} checked={checked[item.id] ?? !item.used} onChange={event => setChecked(values => ({ ...values, [item.id]: event.target.checked }))} />
                <Icon name={item.kind} />
                <button className="material-info material-detail" onClick={() => setMaterialDetail(item)}>
                  <strong>{item.title}</strong><small>{item.kind === 'link' ? '公开链接' : item.kind === 'file' ? '本机附件' : '文本'} · {item.used ? '已整理' : '待提交'}
                    {composer.visuals[item.id]?.length ? ' · 已选画面 ' + composer.visuals[item.id].length : ''}</small>
                </button>
              </div>)}
            </div> : <p className="rail-empty">已加入的材料会列在这里，可勾选后分批整理。</p>}
          </div>
          <div className="rail-footer" hidden={sideTab !== 'materials'}>
            <div className="batch-options">
              <label>整理目标<select value={composer.target} onChange={event => changeComposer({ target: event.target.value })} disabled={busy}>
                <option value="">由 Codex 判断</option>
                {workspace.documents.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
              </select></label>
              <button className="text-button" onClick={() => { void safe(async () => setPrompt(await call<string>('projectPrompt', { projectId: current.id }))) }}>项目默认提示词</button>
            </div>
            <textarea rows={2} maxLength={8000} value={composer.instructions} onChange={event => changeComposer({ instructions: event.target.value })}
              placeholder="补充本批整理要求" aria-label="本批提示词" disabled={actionBusy} />
            <div className="submit-row">
              <small role="status">已选 {selections.length} 份</small>
              <button className="primary" disabled={busy || actionBusy || !selections.length} onClick={() => { void submit() }}>
                {busy ? '整理中…' : actionBusy ? '检查材料…' : '检查并提交'}<Icon name="arrow" />
              </button>
            </div>
          </div>
        </>}
      </div>
    </dialog>
    {chatOpen && current && <ChatDialog key={current.id} projectId={current.id} blocked={busy} drafts={workspace.documents}
      beforeSubmit={flush} onClose={() => setChatOpen(false)} />}
    {materialDetail && current && <MaterialDialog key={materialDetail.id} projectId={current.id} item={materialDetail}
      selected={composer.visuals[materialDetail.id] ?? []}
      onSelection={ids => changeComposer({ visuals: { ...composer.visuals, [materialDetail.id]: ids } })}
      onInsert={draft && !draft.lock && materialDetail.kind === 'file' && /\.(png|jpe?g|webp)$/i.test(materialDetail.content) ? () => {
        const alt = materialDetail.title.replace(/[\[\]\\]/g, '\\$&')
        const image = encodeURIComponent(materialDetail.content).replace(/\(/g, '%28').replace(/\)/g, '%29')
        const body = draft.body + '\n\n![' + alt + '](materials/' + image + ')\n'
        edit({ body }); setEditorSource(body); setMaterialDetail(undefined)
      } : undefined} onClose={() => setMaterialDetail(undefined)} />}
    {prompt !== undefined && current && <Modal title="项目默认提示词" busy={modalBusy} error={error} onClose={() => setPrompt(undefined)}>
      <textarea aria-label="项目默认提示词" data-dialog-focus rows={7} maxLength={8000} value={prompt} onChange={event => setPrompt(event.target.value)} />
      <div className="modal-actions"><button className="primary" disabled={modalBusy} onClick={() => { void modalAction(async () => {
        await call('projectPrompt', { projectId: current.id, value: prompt }); setPrompt(undefined)
      }) }}>保存提示词</button></div>
    </Modal>}
    {batch && <Modal title="提交前检查" busy={actionBusy} error={error} onClose={() => { setError(''); setBatch(undefined) }}>
      <p>{batch.result.usable} / {batch.ids.length} 份材料可用 · {batch.result.images} 张画面</p>
      {batch.result.issues.length > 0 && <ul className="workflow-issues">{batch.result.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
      <div className="modal-actions">
        <button className="secondary" disabled={actionBusy} onClick={() => { setError(''); setBatch(undefined) }}>返回材料</button>
        <button className="primary" disabled={actionBusy || !batch.result.usable} onClick={() => { void sendBatch() }}>
          {batch.result.issues.length ? '确认提交可用内容' : '提交给 Codex'}
        </button>
      </div>
    </Modal>}
    {reviews && <ReviewDialog reviews={reviews} busy={actionBusy} error={reviewError} privateChat={run?.privateChat}
      stale={reviewStale || reviews.some(item => !item.isNew && workspace?.documents.find(doc => doc.id === item.id)?.revision !== item.revision)}
      onClose={() => setReviews(undefined)} onApply={ids => { void applyReview(ids) }} onRestart={() => { void applyReview([], true) }} />}
    {exportResults && <Modal title="整项目导出结果" onClose={() => setExportResults(undefined)}>
      <ul className="workflow-issues">{exportResults.map((item, index) => <li key={index}>
        <strong>{item.title}</strong><br />{item.destination ?? item.error}
      </li>)}</ul>
    </Modal>}
    {newProject && <Modal title="新建项目" busy={modalBusy} error={error} onClose={() => { setNewProject(undefined); setError('') }}>
      <form onSubmit={event => { void createProject(event, false) }}>
        <label>项目名称<input data-dialog-focus value={newTitle} onChange={event => setNewTitle(event.target.value)} required maxLength={160} readOnly={modalBusy} /></label>
        <label>整理功能<select value={newProject} onChange={event => setNewProject(event.target.value as Mode)} disabled={modalBusy}>{Object.entries(modes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <div className="modal-actions"><button type="button" className="secondary" disabled={modalBusy || !newTitle.trim()} onClick={event => { void createProject(event, true) }}>选择本机目录</button>
          <button type="submit" className="primary" disabled={modalBusy || !newTitle.trim()}>{modalBusy ? '正在创建…' : '创建项目'}</button></div>
      </form>
    </Modal>}
    {settings && <Modal title="设置与连接" busy={modalBusy} error={error} onClose={() => { setSettings(undefined); setError('') }}>
      <label>Codex 命令或绝对路径<input data-dialog-focus readOnly={modalBusy} value={settings.codexPath} onChange={event => setSettings({ ...settings, codexPath: event.target.value })} /></label>
      <label className="switch"><input type="checkbox" disabled={modalBusy} checked={settings.external} onChange={event => setSettings({ ...settings, external: event.target.checked })} />允许外部 Codex 连接寻雁</label>
      <p role="status">外部工具服务 · {externalRunning ? '已运行' : '未运行'}</p>
      <label className="switch"><input type="checkbox" disabled={modalBusy} checked={settings.notifications} onChange={event => setSettings({ ...settings, notifications: event.target.checked })} />Windows 待办提醒</label>
      <Feedback text={modalBusy ? '正在处理…' : status} />
      <div className="modal-actions">
        <button className="secondary" disabled={modalBusy} onClick={() => { void modalAction(async () => {
          setStatus('')
          const value = await call<{ requiresAuth: boolean }>('agentStatus')
          setStatus(value.requiresAuth ? '请先在本机登录 Codex。' : '当前已保存的 Codex 已连接。')
        }) }}>检查 Codex</button>
        <button className="secondary" disabled={modalBusy || !externalRunning} onClick={() => { void modalAction(async () => {
          setStatus('')
          setStatus(await call<string>('registerMcp'))
        }) }}>登记外部工具</button>
        <button className="primary" disabled={modalBusy} onClick={() => { void modalAction(async () => {
          await call('setSettings', settings); setSettings(undefined); setNotice('已保存设置')
        }) }}>保存设置</button>
      </div>
    </Modal>}
  </div>
}

function bucket(todo: Todo) {
  if (!todo.due) return '无明确期限'
  const due = new Date(todo.due.length === 10 ? todo.due + 'T23:59:59' : todo.due)
  const now = new Date()
  if (due < now) return '已逾期'
  return due.toDateString() === now.toDateString() ? '今天' : '之后'
}

function TodoWindow() {
  const [items, setItems] = useState<Todo[]>([])
  const [loading, setLoading] = useState(true)
  const [target, setTarget] = useState('')
  const [error, setError] = useState('')
  const [settings, setSettings] = useState<Todo>()
  const [notice, setNotice] = useState('')
  const [modalBusy, setModalBusy] = useState(false)
  const [completing, setCompleting] = useState('')
  const [showCompleted, setShowCompleted] = useState(false)
  const [query, setQuery] = useState('')
  const title = useRef<HTMLHeadingElement>(null)
  function reload() {
    return call<Todo[]>('todos').then(setItems).catch(issue => setError(message(issue))).finally(() => setLoading(false))
  }
  useEffect(() => {
    reload()
    const unChange = window.xunyan.onChange(change => { if (change.areas.includes('todos')) reload() })
    const unTarget = window.xunyan.onTarget(value => setTarget(value.todoId ?? ''))
    const timer = setInterval(reload, 60_000)
    return () => { unChange(); unTarget(); clearInterval(timer) }
  }, [])
  const targetReady = items.some(todo => todo.id === target && todo.checked === showCompleted)
  useEffect(() => {
    if (!targetReady) return
    const row = document.getElementById('todo-' + target)
    row?.scrollIntoView({ block: 'center' })
    row?.querySelector('button')?.focus({ preventScroll: true })
  }, [target, targetReady])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 3000)
    return () => clearTimeout(timer)
  }, [notice])

  async function complete(todo: Todo) {
    if (completing) return
    setCompleting(todo.id)
    setError('')
    const row = document.getElementById('todo-' + todo.id)
    const next = row?.nextElementSibling ?? row?.previousElementSibling
    try {
      await call('toggleTodo', { projectId: todo.projectId, docId: todo.docId, taskId: todo.id, revision: todo.revision, checked: !todo.checked })
      await reload()
      setNotice((todo.checked ? '已重开 · ' : '已完成 · ') + todo.title)
      requestAnimationFrame(() => (next?.querySelector('button') ?? title.current)?.focus({ preventScroll: true }))
    } catch (issue) {
      setError(message(issue))
      await reload()
    } finally { setCompleting('') }
  }

  async function saveReminder(event: FormEvent) {
    event.preventDefault()
    if (!settings || modalBusy) return
    setModalBusy(true)
    setError('')
    const { projectId, docId, id, muted, before, sameDay, due, revision } = settings
    try {
      await call('reminder', { projectId, docId, taskId: id, muted, before, sameDay, due, revision })
      setSettings(undefined)
      setNotice('已更新提醒')
    } catch (issue) { setError(message(issue)) }
    finally { setModalBusy(false) }
  }
  const groups = showCompleted ? ['已完成'] : ['已逾期', '今天', '之后', '无明确期限']
  const remaining = items.filter(todo => todo.checked === showCompleted &&
    (todo.title + ' ' + todo.projectName).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  return <main className="todo-window">
    <header className="todo-head"><Brand small /><span>{todayLabel()}</span></header>
    <div className="todo-scroll">
      <div className="todo-title"><h1 ref={title} tabIndex={-1}>行动清单</h1>{!loading && <span>{remaining.length} 项{showCompleted ? '已完成' : '未完成'}</span>}</div>
      <div className="todo-filter">
        <input type="search" aria-label="查找待办" placeholder="查找事项或项目" value={query} onChange={event => setQuery(event.target.value)} />
        <button className="secondary" aria-pressed={showCompleted} onClick={() => setShowCompleted(!showCompleted)}>{showCompleted ? '查看未完成' : '查看已完成'}</button>
      </div>
      {!settings && <Feedback text={error} error onClose={() => setError('')} />}
      {notice && <div className="toast"><Feedback text={notice} /></div>}
      {loading ? <LoadingLines label="正在读取待办" /> : !error && !remaining.length && <p className="todo-empty">未找到{showCompleted ? '已完成' : '未完成'}的待办</p>}
      {groups.map(group => {
        const selected = remaining.filter(todo => showCompleted || bucket(todo) === group).sort((a, b) => (a.due ?? '').localeCompare(b.due ?? ''))
        return selected.length ? <section className="todo-group" data-urgent={group === '已逾期' || group === '今天'} key={group}><h2>{group} <small>{selected.length}</small></h2>
          <div className="todo-list">
          {selected.map(todo => <div className={'todo-row ' + (todo.id === target ? 'todo-target' : '')} id={'todo-' + todo.id} key={todo.id}>
            <label className="todo-check" title={todo.locked ? 'Codex 正在更新成稿' : '标为完成'}>
              <input type="checkbox" aria-label={(todo.checked ? '重开 ' : '完成 ') + todo.title}
                checked={completing === todo.id ? !todo.checked : todo.checked} disabled={todo.locked || !!completing} onChange={() => { void complete(todo) }} />
            </label>
            <button className="todo-link" title="打开对应成稿" onClick={() => { void call('showTarget', { projectId: todo.projectId, docId: todo.docId, todoId: todo.id }).catch(issue => setError(message(issue))) }}>
              <strong>{todo.title}</strong><small>{todo.projectName}{todo.due && <> · <time dateTime={todo.due}>{todo.due.replace('T', ' ')}</time></>}{todo.locked && ' · 正在更新'}</small>
            </button>
            <button className="icon-button" title={todo.muted ? '期限与提醒（已静音）' : '期限与提醒'} aria-label="期限与提醒" disabled={todo.locked}
              onClick={() => { setError(''); setSettings(todo) }}><Icon name={todo.muted ? 'muted' : 'clock'} /></button>
          </div>)}
          </div></section> : null
      })}
    </div>
    {settings && <Modal title="期限与提醒" label="待办提醒设置" busy={modalBusy} error={error} onClose={() => { setSettings(undefined); setError('') }}>
      <p className="reminder-title">{settings.title}</p>
      <form onSubmit={saveReminder}>
        <div className="reminder-times">
          <label>期限日期<input type="date" value={settings.due?.slice(0, 10) ?? ''} disabled={modalBusy}
            onChange={event => setSettings({ ...settings, due: event.target.value ? event.target.value + (settings.due?.slice(10) ?? '') : null })} /></label>
          <label>具体时间<input type="time" value={settings.due?.slice(11) ?? ''} disabled={modalBusy || !settings.due}
            onChange={event => setSettings({ ...settings, due: settings.due!.slice(0, 10) + (event.target.value ? 'T' + event.target.value : '') })} /></label>
        </div>
        <label className="switch"><input data-dialog-focus type="checkbox" disabled={modalBusy} checked={settings.muted} onChange={event => setSettings({ ...settings, muted: event.target.checked })} />静音此事项</label>
        <div className="reminder-times">
          <label>前一天<input type="time" disabled={settings.muted || modalBusy} value={settings.before ?? '09:00'} onChange={event => setSettings({ ...settings, before: event.target.value || null })} /></label>
          <label>到期当天<input type="time" disabled={settings.muted || modalBusy} value={settings.sameDay ?? '09:00'} onChange={event => setSettings({ ...settings, sameDay: event.target.value || null })} /></label>
        </div>
        <div className="modal-actions"><button type="button" className="secondary" disabled={modalBusy} onClick={() => setSettings(undefined)}>取消</button>
          <button type="submit" className="primary" disabled={modalBusy}>{modalBusy ? '正在应用…' : '应用'}</button></div>
      </form>
    </Modal>}
  </main>
}

const view = new URLSearchParams(window.location.search).get('view')
createRoot(document.getElementById('root')!).render(view === 'todos' ? <TodoWindow /> : <WorkspaceWindow />)
