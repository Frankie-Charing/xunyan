import type { Reply, Target, Update } from '../shared/types'

declare global {
  interface Window {
    xunyan: {
      call: (command: string, args?: object) => Promise<Reply<unknown>>
      dropPaths: (files: File[]) => string[]
      onChange: (callback: (change: Update) => void) => () => void
      onTarget: (callback: (target: Target) => void) => () => void
    }
  }
}
export class CallError extends Error {
  constructor(public code: string, message: string) { super(message) }
}
export async function call<T>(command: string, args?: object): Promise<T> {
  const result = await window.xunyan.call(command, args)
  if (!result.ok) throw new CallError(result.error?.code ?? 'ERROR', result.error?.message ?? '操作失败。')
  return result.value as T
}
export const message = (error: unknown) => error instanceof Error ? error.message : '操作失败。'
