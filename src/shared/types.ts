export const modes = {
  library: '专题资料库',
  actions: '行动清单',
  share: '可分享稿',
} as const
export type Mode = keyof typeof modes
export type Actor = '你' | '内置 Codex' | '外部 Codex'
export type RunState = 'planning' | 'waiting' | 'running' | 'reviewing' | 'cancelling' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface Project { id: string; name: string; mode: Mode; root: string }
export interface Draft {
  id: string; title: string; body: string; revision: number; lock: string | null; updated: number
}
export interface Material {
  id: string; kind: 'text' | 'link' | 'file'; title: string; content: string; note: string;
  added: number; used: number | null
}
export interface MaterialPreview {
  text: string; issues: string[]; visuals: { index: number; label: string; image: string }[]
}
export interface BatchCheck { token: string; issues: string[]; usable: number; images: number }
export interface DraftReview { id: string; title: string; body: string; previousTitle: string; previousBody: string; revision: number; isNew?: boolean }
export interface Todo {
  position?: number
  id: string; projectId: string; projectName: string; docId: string; title: string;
  checked: boolean; due: string | null; revision: number; locked: boolean;
  muted: boolean; before: string | null; sameDay: string | null;
}
export interface Run {
  id: string; state: RunState; detail: string; outline: string; example: string;
  targets: string[]; materialIds: string[]; revisions: Record<string, number>;
  privateChat?: boolean
}
export interface Activity { id: number; actor: Actor; label: string; time: number }
export interface Workspace {
  project: Project; documents: Draft[]; materials: Material[]; run: Run | null; activity: Activity[];
}
export interface Target { projectId: string; docId: string; todoId?: string }
export type Update = { projectId: string; areas: ('documents' | 'materials' | 'run' | 'activity' | 'todos')[] }
export interface Settings { external: boolean; notifications: boolean; codexPath: string }
export interface Reply<T> { ok: boolean; value?: T; error?: { code: string; message: string } }

export const activeStates = new Set<RunState>(['planning', 'waiting', 'running', 'reviewing', 'cancelling'])
