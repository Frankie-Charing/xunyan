import { z } from 'zod'
import type { Actor } from '../shared/types.js'

const id = z.uuid()
const title = z.string().trim().min(1).max(160)
const body = z.string().max(300_000)
const revision = z.number().int().positive()
const project = { projectId: id }
const document = { ...project, docId: id }
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable()
const material = { ...project, materialId: id }
const batch = { ...project, materialIds: z.array(id).min(1).max(80) }
const format = z.enum(['md', 'docx', 'pdf'])
const chatScope = z.object({
  platform: z.enum(['qq', 'wechat']), chat: title, kind: z.enum(['group', 'private']),
  start: z.iso.date(), end: z.iso.date(),
})
const chatMessage = { ...project, messageId: id }
export const schemas = {
  projects: z.object({}),
  workspace: z.object(project),
  createProject: z.object({ name: title, mode: z.enum(['library', 'actions', 'share']) }),
  createProjectAt: z.object({ name: title, mode: z.enum(['library', 'actions', 'share']) }),
  readDraft: z.object(document),
  createDraft: z.object({ ...project, title, body }),
  updateDraft: z.object({ ...document, revision, title, body }),
  todos: z.object({ projectId: id.optional() }),
  toggleTodo: z.object({ ...document, taskId: id, revision, checked: z.boolean() }),
  reminder: z.object({ ...document, taskId: id, muted: z.boolean(), before: time, sameDay: time,
    due: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/).nullable().optional(), revision: revision.optional() }),
  addText: z.object({ ...project, title, content: z.string().trim().min(1).max(300_000), note: z.string().max(5000).default('') }),
  addLink: z.object({ ...project, url: z.string().url().max(2048), note: z.string().max(5000).default('') }),
  addFiles: z.object(project),
  addDropped: z.object({ ...project, paths: z.array(z.string().max(1024)).min(1).max(80) }),
  addImage: z.object({ ...project, image: z.string().max(8_000_000) }),
  materialPreview: z.object({ ...material, visuals: z.boolean().default(false) }),
  draftImage: z.object({ ...project, source: z.string().max(1024) }),
  editMaterial: z.object({ ...material, title, note: z.string().max(5000), text: body.optional() }),
  removeMaterial: z.object(material),
  projectPrompt: z.object({ ...project, value: z.string().max(8000).optional() }),
  checkBatch: z.object({ ...batch, choices: z.record(id, z.array(z.number().int().min(1).max(60)).max(12)) }),
  submitChecked: z.object({ ...batch, instructions: z.string().max(8000), target: id.optional(), token: id, allowPartial: z.boolean() }),
  submit: z.object({ ...project, materialIds: z.array(id).min(1).max(80), instructions: z.string().max(8000).default('') }),
  chatBegin: z.object({ ...project, scope: chatScope }),
  chatPreview: z.object(project),
  chatClear: z.object(project),
  chatFind: z.object(project),
  chatRead: z.object({ ...project, fromCandidate: z.boolean() }),
  chatAutoStart: z.object({ ...project, scope: chatScope, fromCandidate: z.boolean(), instructions: z.string().max(8000), target: id.optional() }),
  chatAutoStatus: z.object(project),
  chatAutoResume: z.object(project),
  chatImageRead: z.object(chatMessage),
  chatPaste: z.object({ ...project, text: z.string().min(1).max(900000) }),
  chatImport: z.object(project),
  chatEdit: z.object({ ...project, messageId: id.optional(), at: z.string().max(25), sender: title,
    kind: z.enum(['text', 'voice', 'image', 'file', 'share']), text: z.string().max(75000),
    url: z.string().url().max(2048).optional(), duration: z.number().int().min(1).max(120).optional(), transcript: z.string().max(75000).optional() }),
  chatAttach: z.object(chatMessage),
  chatImage: z.object({ ...chatMessage, image: z.string().max(8_000_000) }),
  chatVoiceStatus: z.object({}),
  chatVoiceEnable: z.object({}),
  chatCaptureStart: z.object(chatMessage),
  chatCaptureEnd: z.object({ ...project, use: z.boolean() }),
  chatCheck: z.object({ ...project, ids: z.array(id).min(1).max(600) }),
  chatSubmit: z.object({ ...project, token: id, allowPartial: z.boolean(), instructions: z.string().max(8000), target: id.optional() }),
  chatResetReview: z.object({ ...project, runId: id }),
  confirm: z.object({ ...project, runId: id }),
  cancel: z.object({ ...project, runId: id }),
  review: z.object({ ...project, runId: id }),
  completeReview: z.object({ ...project, runId: id, accept: z.array(id).max(30) }),
  export: z.object({ ...document, format, choosePath: z.boolean() }),
  exportProject: z.object({ ...project, format }),
  showTarget: z.object({ ...document, todoId: id.optional() }),
  showTodos: z.object({}),
  settings: z.object({}),
  setSettings: z.object({ external: z.boolean().optional(), notifications: z.boolean().optional(), codexPath: z.string().trim().min(1).max(1000).optional() }),
  agentStatus: z.object({}),
  connectionStatus: z.object({}),
  registerMcp: z.object({}),
  editing: z.object({ ...document, active: z.boolean() }),
}
export type Command = keyof typeof schemas
export type Handlers = { [K in Command]: (input: z.output<typeof schemas[K]>, actor: Actor, windowId: number) => unknown }
export const externalCommands = {
  projects: '列出寻雁中的项目及其 ID。',
  workspace: '读取指定项目的文档、材料、整理进度与近期操作。',
  createProject: '新建寻雁项目，使用默认本机目录。',
  readDraft: '读取一份成稿的全文和当前修订号。',
  createDraft: '在明确指定的项目内新增一份 Markdown 成稿。',
  updateDraft: '依据刚读到的修订号更新指定成稿；冲突时重读再合并。',
  todos: '列出所有或指定项目的待办。',
  toggleTodo: '根据项目、文档、任务和修订号更新完成状态。',
  addText: '在指定项目补充文本或摘录，等用户要求提交。',
  addLink: '在指定项目登记公开链接，提交时才读取。',
  submit: '当用户明确要求开工时，提交明确指定的材料 ID。',
} as const
