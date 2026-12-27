import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync, copyFileSync, unlinkSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { activeStates, type Activity, type Actor, type Draft, type DraftReview, type Material, type Mode, type Project, type Run, type RunState, type Settings, type Todo, type Update, type Workspace } from '../shared/types.js'
import { dueAt, extractTasks } from './tasks.js'

export class AppError extends Error {
  constructor(public code: string, message: string) { super(message) }
}

function dbAt(path: string) {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL;')
  return db
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

const defaultSettings: Settings = { notifications: true, codexPath: 'codex' }
type Row = Record<string, unknown>
type TaskRow = { id: string; title: string; offset: number; checked: number; due: string | null; muted: number; before: string | null; sameDay: string | null }
export type DraftChange = { id: string | null; title: string; body: string }

export class Store extends EventEmitter {
  private catalog: DatabaseSync
  private databases = new Map<string, DatabaseSync>()
  private chatRuns = new Map<string, { outline: string; example: string; candidates?: DraftReview[] }>()

  constructor(public home: string) {
    super()
    mkdirSync(home, { recursive: true })
    this.catalog = dbAt(join(home, 'catalog.sqlite'))
    this.catalog.exec(`
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, root TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    `)
    for (const project of this.projects()) {
      if (!existsSync(join(project.root, 'project.sqlite'))) continue
      const db = this.db(project)
      transaction(db, () => {
        db.prepare("UPDATE runs SET state='interrupted', detail=? WHERE state IN ('planning','waiting','running','cancelling')").run('上次任务已中断，可重新提交。')
        db.prepare("UPDATE runs SET state='interrupted', detail=? WHERE state='reviewing' AND materialIds='[]'").run('聊天整理已中断，请重新导入。')
        db.exec('UPDATE documents SET lock=NULL WHERE lock IS NOT NULL')
      })
    }
  }

  close() {
    this.chatRuns.clear()
    for (const db of this.databases.values()) db.close()
    this.catalog.close()
  }

  settings(): Settings {
    const value = this.catalog.prepare('SELECT value FROM settings WHERE id=1').get()?.value as string | undefined
    const saved = value ? JSON.parse(value) as Partial<Settings> : {}
    return { notifications: saved.notifications ?? defaultSettings.notifications, codexPath: saved.codexPath ?? defaultSettings.codexPath }
  }

  setSettings(update: Partial<Settings>): Settings {
    const settings = { ...this.settings(), ...update }
    this.catalog.prepare('INSERT INTO settings VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(settings))
    return settings
  }

  projects(): Project[] {
    return this.catalog.prepare('SELECT * FROM projects ORDER BY rowid DESC').all() as unknown as Project[]
  }

  project(id: string): Project {
    const project = this.catalog.prepare('SELECT * FROM projects WHERE id=?').get(id) as unknown as Project | undefined
    if (!project) throw new AppError('NOT_FOUND', '项目不存在。')
    return project
  }

  private db(project: Project, create = false): DatabaseSync {
    const existing = this.databases.get(project.id)
    if (existing) return existing
    const path = join(project.root, 'project.sqlite')
    if (!create && !existsSync(path)) throw new AppError('PROJECT_OFFLINE', '项目目录不可用，请检查磁盘和路径。')
    const db = dbAt(path)
    db.exec(`
      CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, lock TEXT, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS materials(id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, note TEXT NOT NULL, added INTEGER NOT NULL, used INTEGER);
      CREATE TABLE IF NOT EXISTS todos(id TEXT PRIMARY KEY, docId TEXT REFERENCES documents(id) ON DELETE CASCADE, title TEXT NOT NULL, offset INTEGER NOT NULL, checked INTEGER NOT NULL, due TEXT, muted INTEGER DEFAULT 0, before TEXT, sameDay TEXT);
      CREATE INDEX IF NOT EXISTS todos_doc ON todos(docId);
      CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, state TEXT NOT NULL, detail TEXT NOT NULL, outline TEXT NOT NULL DEFAULT '', example TEXT NOT NULL DEFAULT '', targets TEXT NOT NULL DEFAULT '[]', materialIds TEXT NOT NULL, revisions TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS activity(id INTEGER PRIMARY KEY, actor TEXT NOT NULL, label TEXT NOT NULL, time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS delivered(taskId TEXT NOT NULL, due TEXT NOT NULL, stage TEXT NOT NULL, PRIMARY KEY(taskId,due,stage));
      CREATE TABLE IF NOT EXISTS project_options(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS material_text(id TEXT PRIMARY KEY REFERENCES materials(id) ON DELETE CASCADE, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reviews(runId TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, payload TEXT NOT NULL, report TEXT NOT NULL);
    `)
    this.databases.set(project.id, db)
    return db
  }

  createProject(name: string, mode: Mode, actor: Actor, parent?: string): Project {
    const id = randomUUID()
    const safeName = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/, '').slice(0, 55)
    const base = parent ? realpathSync(parent) : join(this.home, 'projects')
    const root = resolve(base, safeName + '-' + id.slice(0, 8))
    mkdirSync(base, { recursive: true })
    mkdirSync(root)
    mkdirSync(join(root, 'materials'))
    const project = { id, name, mode, root }
    const db = this.db(project, true)
    this.log(db, actor, '新建项目')
    this.catalog.prepare('INSERT INTO projects VALUES(?,?,?,?)').run(id, name, mode, root)
    this.changed(id, 'activity')
    return project
  }

  workspace(id: string, includeChatPreview = false): Workspace {
    const project = this.project(id)
    const db = this.db(project)
    const run = this.runRow(db.prepare('SELECT * FROM runs ORDER BY rowid DESC LIMIT 1').get())
    const chat = includeChatPreview && run?.privateChat ? this.chatRuns.get(run.id) : undefined
    return {
      project,
      documents: db.prepare('SELECT * FROM documents ORDER BY rowid').all() as unknown as Draft[],
      materials: db.prepare('SELECT * FROM materials ORDER BY rowid').all() as unknown as Material[],
      run: run && chat ? { ...run, outline: chat.outline, example: chat.example } : run,
      activity: db.prepare('SELECT * FROM activity ORDER BY id DESC LIMIT 80').all() as unknown as Activity[],
    }
  }

  prompt(projectId: string, value?: string) {
    const db = this.db(this.project(projectId))
    if (value !== undefined) db.prepare("INSERT OR REPLACE INTO project_options VALUES('prompt',?)").run(value)
    return String(db.prepare("SELECT value FROM project_options WHERE key='prompt'").get()?.value ?? '')
  }

  materialOverride(projectId: string, id: string) {
    return this.db(this.project(projectId)).prepare('SELECT value FROM material_text WHERE id=?').get(id)?.value as string | undefined
  }

  changeMaterial(projectId: string, id: string, change?: { title: string; note: string; text?: string }) {
    const project = this.project(projectId)
    const db = this.db(project)
    const material = transaction(db, () => {
      const workspace = this.workspace(projectId)
      if (workspace.run && activeStates.has(workspace.run.state) && workspace.run.materialIds.includes(id)) {
        throw new AppError('BUSY', '这份材料正在整理中。')
      }
      const item = workspace.materials.find(value => value.id === id)
      if (!item) throw new AppError('NOT_FOUND', '材料不存在。')
      if (!change && item.kind === 'file' && workspace.documents.some(doc =>
        doc.body.includes('materials/' + item.content) || doc.body.includes('materials/' + encodeURIComponent(item.content).replace(/\(/g, '%28').replace(/\)/g, '%29')))) {
        throw new AppError('IN_USE', '材料已被成稿引用，请先移除原稿中的引用。')
      }
      if (change) {
        db.prepare('UPDATE materials SET title=?,note=?,used=NULL WHERE id=?').run(change.title, change.note, id)
        if (change.text !== undefined) db.prepare('INSERT OR REPLACE INTO material_text VALUES(?,?)').run(id, change.text)
      } else db.prepare('DELETE FROM materials WHERE id=?').run(id)
      this.log(db, '你', change ? '更新材料「' + change.title + '」' : '移除材料「' + item.title + '」')
      return item
    })
    this.changed(projectId, 'materials', 'activity')
    if (!change && material.kind === 'file') {
      try { unlinkSync(join(project.root, 'materials', basename(material.content))) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new AppError('FILE', '材料已从项目移除，但本地附件未能清理。')
      }
    }
  }

  private log(db: DatabaseSync, actor: Actor, label: string) {
    db.prepare('INSERT INTO activity(actor,label,time) VALUES(?,?,?)').run(actor, label, Date.now())
  }

  private changed(projectId: string, ...areas: Update['areas']) {
    this.emit('changed', { projectId, areas } satisfies Update)
  }

  draft(projectId: string, docId: string): Draft {
    const document = this.db(this.project(projectId)).prepare('SELECT * FROM documents WHERE id=?').get(docId)
    if (!document) throw new AppError('NOT_FOUND', '成稿不存在。')
    return document as unknown as Draft
  }

  private saveDraft(db: DatabaseSync, mode: Mode, title: string, body: string, current?: Draft): Draft {
    const id = current?.id ?? randomUUID()
    const revision = (current?.revision ?? 0) + 1
    const updated = Date.now()
    db.prepare(`INSERT INTO documents(id,title,body,revision,updated) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,revision=excluded.revision,updated=excluded.updated`)
      .run(id, title, body, revision, updated)
    if (mode === 'actions') this.indexTasks(db, id, body)
    return { id, title, body, revision, lock: current?.lock ?? null, updated }
  }

  writeDraft(projectId: string, actor: Actor, data: { id?: string; title: string; body: string; revision?: number }): Draft {
    const project = this.project(projectId)
    const db = this.db(project)
    const document = transaction(db, () => {
      const current = data.id ? this.draft(projectId, data.id) : undefined
      if (current?.lock) throw new AppError('LOCKED', 'Agent 正在处理这份成稿。')
      if (current && current.revision !== data.revision) throw new AppError('STALE', '成稿已变化，请重读后再修改。')
      if (current && current.title === data.title && current.body === data.body) return current
      const result = this.saveDraft(db, project.mode, data.title, data.body, current)
      this.log(db, actor, `${current ? '更新' : '新建'}成稿「${data.title}」`)
      return result
    })
    this.changed(projectId, 'documents', 'todos', 'activity')
    return document
  }

  private indexTasks(db: DatabaseSync, docId: string, body: string) {
    const old = db.prepare('SELECT * FROM todos WHERE docId=? ORDER BY offset').all(docId) as unknown as TaskRow[]
    const tasks = extractTasks(body)
    const usedIds = new Set<string>()
    const count = (list: { title: string }[]) => {
      const totals = new Map<string, number>()
      for (const task of list) totals.set(task.title, (totals.get(task.title) ?? 0) + 1)
      return totals
    }
    const oldCount = count(old)
    const newCount = count(tasks)
    const upsert = db.prepare(`INSERT INTO todos(id,docId,title,offset,checked,due) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title,offset=excluded.offset,checked=excluded.checked,due=excluded.due`)
    tasks.forEach((task, index) => {
      const match = oldCount.get(task.title) === 1 && newCount.get(task.title) === 1
        ? old.find(row => row.title === task.title)
        : old[index]?.title === task.title && old[index]?.offset === task.offset ? old[index] : undefined
      const id = match && !usedIds.has(match.id) ? match.id : randomUUID()
      usedIds.add(id)
      upsert.run(id, docId, task.title, task.offset, Number(task.checked), task.due)
      if (match && match.due !== task.due) db.prepare('DELETE FROM delivered WHERE taskId=?').run(id)
    })
    for (const row of old) {
      if (usedIds.has(row.id)) continue
      db.prepare('DELETE FROM delivered WHERE taskId=?').run(row.id)
      db.prepare('DELETE FROM todos WHERE id=?').run(row.id)
    }
  }

  todos(projectId?: string): Todo[] {
    const projects = projectId ? [this.project(projectId)] : this.projects()
    return projects.filter(project => project.mode === 'actions' && existsSync(join(project.root, 'project.sqlite')))
      .flatMap(project => this.db(project).prepare(`SELECT t.*,d.revision,d.lock,
        ROW_NUMBER() OVER (PARTITION BY t.docId ORDER BY t.offset)-1 AS position
        FROM todos t JOIN documents d ON t.docId=d.id ORDER BY t.offset`).all().map(row => ({
        id: String(row.id), projectId: project.id, projectName: project.name, docId: String(row.docId),
        title: String(row.title), due: row.due as string | null, revision: Number(row.revision),
        checked: Boolean(row.checked), muted: Boolean(row.muted), locked: Boolean(row.lock), position: Number(row.position),
        before: row.before as string | null, sameDay: row.sameDay as string | null,
      })))
  }

  toggle(projectId: string, docId: string, taskId: string, revision: number, checked: boolean, actor: Actor) {
    const db = this.db(this.project(projectId))
    const task = db.prepare('SELECT * FROM todos WHERE id=? AND docId=?').get(taskId, docId) as unknown as TaskRow | undefined
    if (!task) throw new AppError('NOT_FOUND', '待办已变化，请刷新。')
    const doc = this.draft(projectId, docId)
    if (doc.revision !== revision) throw new AppError('STALE', '待办已变化，请刷新。')
    if (!/[ xX]/.test(doc.body[task.offset] ?? '') || doc.body[task.offset - 1] !== '[' || doc.body[task.offset + 1] !== ']') {
      throw new AppError('STALE', '待办位置已变化，请刷新。')
    }
    return this.writeDraft(projectId, actor, {
      id: docId, title: doc.title, revision, body: doc.body.slice(0, task.offset) + (checked ? 'x' : ' ') + doc.body.slice(task.offset + 1),
    })
  }

  reminder(projectId: string, docId: string, taskId: string, muted: boolean, before: string | null, sameDay: string | null, due?: string | null, revision?: number) {
    const project = this.project(projectId)
    const db = this.db(project)
    transaction(db, () => {
      const task = db.prepare('SELECT * FROM todos WHERE id=? AND docId=?').get(taskId, docId) as unknown as TaskRow | undefined
      if (!task) throw new AppError('NOT_FOUND', '待办不存在。')
      let currentId = taskId
      if (due !== undefined) {
        const doc = this.draft(projectId, docId)
        if (doc.lock || doc.revision !== revision) throw new AppError('STALE', '成稿已有变化，请重新打开待办。')
        if (due !== task.due) {
          if (due && !dueAt(due)) throw new AppError('INPUT', '期限日期无效。')
          const source = extractTasks(doc.body).find(line => line.offset === task.offset)?.dueSource
          if (task.due && !source) throw new AppError('INPUT', '期限含 Markdown 格式，请在原稿中编辑。')
          const lineEnd = doc.body.indexOf('\n', task.offset)
          const insert = lineEnd === -1 ? doc.body.length : lineEnd - (doc.body[lineEnd - 1] === '\r' ? 1 : 0)
          const start = source?.start ?? insert
          const end = source?.end ?? insert
          const replacement = due ? (source ? '' : ' ') + '期限：' + due.replace('T', ' ') : ''
          db.prepare('UPDATE todos SET offset=offset+? WHERE docId=? AND offset>?').run(replacement.length - (end - start), docId, start)
          this.saveDraft(db, project.mode, doc.title, doc.body.slice(0, start) + replacement + doc.body.slice(end), doc)
          currentId = String(db.prepare('SELECT id FROM todos WHERE docId=? AND offset=?').get(docId, task.offset)?.id ?? '')
          if (!currentId) throw new AppError('STALE', '无法定位待办期限。')
        }
      }
      db.prepare('UPDATE todos SET muted=?,before=?,sameDay=? WHERE id=? AND docId=?').run(Number(muted), before, sameDay, currentId, docId)
      this.log(db, '你', '调整待办期限和提醒')
    })
    this.changed(projectId, 'documents', 'todos', 'activity')
  }

  delivered(todo: Todo): Set<string> {
    return new Set(this.db(this.project(todo.projectId)).prepare('SELECT stage FROM delivered WHERE taskId=? AND due=?').all(todo.id, todo.due).map(row => String(row.stage)))
  }

  markDelivered(todo: Todo, stages: string[]) {
    const db = this.db(this.project(todo.projectId))
    transaction(db, () => {
      const stmt = db.prepare('INSERT OR IGNORE INTO delivered VALUES(?,?,?)')
      for (const stage of stages) stmt.run(todo.id, todo.due, stage)
    })
  }

  addMaterial(projectId: string, actor: Actor, kind: Material['kind'], title: string, content: string, note = '') {
    const project = this.project(projectId)
    const db = this.db(project)
    const id = randomUUID()
    if (kind === 'file') {
      const filename = id + '-' + basename(content)
      copyFileSync(content, join(project.root, 'materials', filename), 1)
      content = filename
    }
    db.prepare('INSERT INTO materials VALUES(?,?,?,?,?,?,NULL)').run(id, kind, title, content, note, Date.now())
    this.log(db, actor, `添加材料「${title}」`)
    this.changed(projectId, 'materials', 'activity')
    return id
  }

  addImage(projectId: string, buffer: Buffer, ext: string) {
    const project = this.project(projectId)
    const filename = randomUUID() + ext
    const db = this.db(project)
    writeFileSync(join(project.root, 'materials', filename), buffer, { flag: 'wx' })
    const id = randomUUID()
    db.prepare('INSERT INTO materials VALUES(?,?,?,?,?,?,NULL)').run(id, 'file', '粘贴的截图' + ext, filename, '', Date.now())
    this.log(db, '你', '添加截图')
    this.changed(projectId, 'materials', 'activity')
    return id
  }

  private runRow(row: Row | undefined): Run | null {
    return row ? {
      ...row,
      targets: JSON.parse(String(row.targets)), materialIds: JSON.parse(String(row.materialIds)), revisions: JSON.parse(String(row.revisions)),
      ...(row.materialIds === '[]' ? { privateChat: true } : {}),
    } as Run : null
  }

  run(projectId: string, id: string): Run {
    const run = this.runRow(this.db(this.project(projectId)).prepare('SELECT * FROM runs WHERE id=?').get(id))
    if (!run) throw new AppError('NOT_FOUND', '整理任务不存在。')
    const chat = run.privateChat ? this.chatRuns.get(id) : undefined
    return chat ? { ...run, outline: chat.outline, example: chat.example } : run
  }

  createRun(projectId: string, materialIds: string[], actor: Actor, privateChat = false): Run {
    const db = this.db(this.project(projectId))
    const id = randomUUID()
    transaction(db, () => {
      const last = this.workspace(projectId).run
      if (last && activeStates.has(last.state)) throw new AppError('BUSY', '这个项目已有整理任务。')
      const material = db.prepare('SELECT 1 FROM materials WHERE id=?')
      if (privateChat ? materialIds.length : !materialIds.length || materialIds.some(item => !material.get(item))) {
        throw new AppError('INPUT', '请指定本项目的材料。')
      }
      db.prepare('INSERT INTO runs(id,state,detail,materialIds) VALUES(?,?,?,?)').run(id, 'planning', '正在梳理材料和选择成稿', JSON.stringify([...new Set(materialIds)]))
      this.log(db, actor, privateChat ? '提交临时聊天批次' : `提交 ${new Set(materialIds).size} 份材料`)
    })
    if (privateChat) this.chatRuns.set(id, { outline: '', example: '' })
    this.changed(projectId, 'run', 'activity')
    return this.run(projectId, id)
  }

  plan(projectId: string, runId: string, targets: string[], outline: string, example: string, wait: boolean) {
    const db = this.db(this.project(projectId))
    const unique = [...new Set(targets)]
    const revisions = Object.fromEntries(unique.map(id => [id, this.draft(projectId, id).revision]))
    const chat = this.chatRuns.get(runId)
    if (chat) { chat.outline = outline; chat.example = example }
    db.prepare('UPDATE runs SET targets=?,revisions=?,outline=?,example=?,state=?,detail=? WHERE id=?').run(
      JSON.stringify(unique), JSON.stringify(revisions), chat ? '' : outline, chat ? '' : example,
      wait ? 'waiting' : 'planning', wait ? '等你确认提纲' : '正在准备生成', runId)
    this.changed(projectId, 'run')
  }

  lock(projectId: string, runId: string) {
    const db = this.db(this.project(projectId))
    transaction(db, () => {
      const run = this.run(projectId, runId)
      if (run.state !== 'planning' && run.state !== 'waiting') throw new AppError('STALE', '该整理已停止。')
      for (const id of run.targets) {
        const doc = this.draft(projectId, id)
        if (doc.revision !== run.revisions[id] || doc.lock) throw new AppError('STALE', '目标文档已变化，需要重新核对提纲。')
        db.prepare('UPDATE documents SET lock=? WHERE id=?').run(runId, id)
      }
      db.prepare("UPDATE runs SET state='running', detail=? WHERE id=?").run('Codex 正在生成成稿', runId)
    })
    this.changed(projectId, 'documents', 'todos', 'run')
  }

  progress(projectId: string, runId: string, detail: string) {
    if (this.chatRuns.has(runId)) return
    const db = this.db(this.project(projectId))
    db.prepare("UPDATE runs SET detail=? WHERE id=? AND state IN ('planning','running')").run(detail, runId)
    this.changed(projectId, 'run')
  }

  finish(projectId: string, runId: string, state: RunState, detail: string) {
    const db = this.db(this.project(projectId))
    if (this.run(projectId, runId).privateChat) {
      detail = state === 'failed' ? '聊天整理失败，请查看该批的读取与整理状态。'
        : state === 'cancelling' ? '正在停止聊天整理。' : '临时聊天整理已结束。'
      if (state !== 'cancelling') this.chatRuns.delete(runId)
    }
    transaction(db, () => {
      if (state !== 'cancelling') db.prepare('UPDATE documents SET lock=NULL WHERE lock=?').run(runId)
      db.prepare('UPDATE runs SET state=?,detail=? WHERE id=?').run(state, detail, runId)
      if (state !== 'cancelling') this.log(db, '内置 Codex', detail)
    })
    this.changed(projectId, 'run', 'documents', 'todos', 'activity')
  }

  applyRun(projectId: string, runId: string, changes: DraftChange[], report: string) {
    const project = this.project(projectId)
    const db = this.db(project)
    const chat = this.chatRuns.get(runId)
    const pending = transaction(db, () => {
      const run = this.run(projectId, runId)
      if (run.state !== 'running') throw new AppError('STALE', '该次整理已停止。')
      const pending: DraftReview[] = []
      let created = 0
      for (const change of changes) {
        if (change.id && (!run.targets.includes(change.id) || pending.some(item => item.id === change.id))) throw new AppError('RESULT', 'Agent 返回了计划之外或重复的修改。')
        const old = change.id ? this.draft(projectId, change.id) : undefined
        if (old && (old.lock !== runId || old.revision !== run.revisions[old.id])) throw new AppError('STALE', '目标文档已变化。')
        if (old) pending.push({ ...change, id: old.id, previousTitle: old.title, previousBody: old.body, revision: old.revision })
        else if (chat) pending.push({ ...change, id: randomUUID(), previousTitle: '', previousBody: '', revision: 0, isNew: true })
        else { this.saveDraft(db, project.mode, change.title, change.body); created++ }
      }
      db.prepare('UPDATE documents SET lock=NULL WHERE lock=?').run(runId)
      if (pending.length) {
        if (!chat) db.prepare('INSERT INTO reviews VALUES(?,?,?)').run(runId, JSON.stringify(pending), report)
        db.prepare("UPDATE runs SET state='reviewing',detail=? WHERE id=?").run(chat ? '聊天成稿等待确认。' : '旧稿更新等待确认。', runId)
      } else {
        if (created) this.markMaterials(db, run)
        db.prepare("UPDATE runs SET state='done',detail=? WHERE id=?").run(chat ? '聊天整理结束，没有生成可确认的成稿。' : report, runId)
      }
      if (created) this.log(db, '内置 Codex', `已新增 ${created} 份成稿`)
      return pending
    })
    if (chat) {
      if (pending.length) chat.candidates = pending
      else this.chatRuns.delete(runId)
    }
    this.changed(projectId, 'documents', 'todos', 'materials', 'run', 'activity')
  }

  review(projectId: string, runId: string): DraftReview[] {
    if (this.run(projectId, runId).privateChat) {
      const candidates = this.chatRuns.get(runId)?.candidates
      if (!candidates) throw new AppError('STALE', '这批临时成稿已清理。')
      return candidates
    }
    const row = this.db(this.project(projectId)).prepare('SELECT payload FROM reviews WHERE runId=?').get(runId)
    if (!row) throw new AppError('STALE', '这批审稿已结束。')
    return JSON.parse(String(row.payload))
  }

  completeReview(projectId: string, runId: string, accept: string[]) {
    const project = this.project(projectId)
    const db = this.db(project)
    transaction(db, () => {
      const run = this.run(projectId, runId)
      if (run.state !== 'reviewing') throw new AppError('STALE', '这批审稿已结束。')
      const candidates = this.review(projectId, runId)
      const selected = candidates.filter(item => accept.includes(item.id))
      if (selected.length !== accept.length) throw new AppError('INPUT', '审稿选择无效。')
      for (const item of selected) {
        const current = item.isNew ? undefined : this.draft(projectId, item.id)
        if (current && (current.lock || current.revision !== item.revision)) throw new AppError('STALE', '旧稿已变化，请重新准备本批材料。')
        this.saveDraft(db, project.mode, item.title, item.body, current)
      }
      const report = String(db.prepare('SELECT report FROM reviews WHERE runId=?').get(runId)?.report ?? '')
      if (selected.length === candidates.length) this.markMaterials(db, run)
      const detail = `接受 ${selected.length} 份更新，跳过 ${candidates.length - selected.length} 份。` + (report ? '\n' + report : '')
      db.prepare('DELETE FROM reviews WHERE runId=?').run(runId)
      db.prepare("UPDATE runs SET state='done',detail=? WHERE id=?").run(detail, runId)
      this.log(db, '你', detail)
    })
    this.chatRuns.delete(runId)
    this.changed(projectId, 'documents', 'todos', 'materials', 'run', 'activity')
  }

  chatRunReceipt(projectId: string, runId: string): { saved: boolean; updated: boolean; usage?: undefined } | undefined {
    const row = this.db(this.project(projectId)).prepare("SELECT detail FROM runs WHERE id=? AND state='done' AND materialIds='[]'").get(runId)
    if (!row) return
    const updated = row.detail === '已更新指定成稿。'
    return { saved: updated || row.detail === '已保存新聊天成稿。', updated }
  }

  saveChatDraft(projectId: string, runId: string, title: string, body: string, target?: Pick<Draft, 'id' | 'revision'>) {
    const project = this.project(projectId)
    const db = this.db(project)
    const result = transaction(db, () => {
      const run = this.run(projectId, runId)
      if (!run.privateChat || run.state !== 'running') throw new AppError('STALE', '聊天整理已停止。')
      const row = target ? db.prepare('SELECT * FROM documents WHERE id=?').get(target.id) as unknown as Draft | undefined : undefined
      const current = row && !row.lock && row.revision === target?.revision ? row : undefined
      const draft = this.saveDraft(db, project.mode, title, body, current)
      const detail = current ? '已更新指定成稿。' : '已保存新聊天成稿。'
      db.prepare("UPDATE runs SET state='done',detail=? WHERE id=?").run(detail, runId)
      this.log(db, '内置 Codex', detail)
      return { draft, updated: !!current }
    })
    this.chatRuns.delete(runId)
    this.changed(projectId, 'documents', 'todos', 'run', 'activity')
    return result
  }

  private markMaterials(db: DatabaseSync, run: Run) {
    const record = db.prepare('UPDATE materials SET used=? WHERE id=?')
    for (const id of run.materialIds) record.run(Date.now(), id)
  }
}
