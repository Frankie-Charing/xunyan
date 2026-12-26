import { useEffect, useRef, useState } from 'react'
import { Editor, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, rootCtx } from '@milkdown/kit/core'
import { commonmark, toggleStrongCommand, wrapInBulletListCommand, wrapInHeadingCommand } from '@milkdown/kit/preset/commonmark'
import { gfm, insertTableCommand } from '@milkdown/kit/preset/gfm'
import { listener, listenerConfigCtx, listenerCtx } from '@milkdown/kit/plugin/listener'
import { callCommand, insert, replaceAll } from '@milkdown/kit/utils'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import type { EditorState } from '@milkdown/kit/prose/state'
import { Icon, LoadingLines } from './Controls'
import { call } from './api'

function taskDecorations({ doc }: EditorState, highlight?: number) {
  if (highlight === undefined) return null
  const matched: Decoration[] = []
  let index = 0
  doc.descendants((node, pos) => {
    if (node.type.name === 'list_item' && typeof node.attrs.checked === 'boolean' && index++ === highlight) {
      matched.push(Decoration.node(pos, pos + node.nodeSize, { class: 'task-target', tabindex: '-1' }))
    }
  })
  return DecorationSet.create(doc, matched)
}

export default function RichEditor({ projectId, value, empty, locked, highlight, onChange, onError }: {
  projectId: string; value: string; empty: boolean; locked: boolean; highlight?: number; onChange: (value: string) => void; onError: (issue: unknown) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const editor = useRef<Editor | undefined>(undefined)
  const [ready, setReady] = useState(false)
  const last = useRef(value)
  const applying = useRef(false)
  const located = useRef<number | undefined>(undefined)
  const state = useRef({ value, locked, highlight, onChange, onError })
  state.current = { value, locked, highlight, onChange, onError }

  function synchronize(instance: Editor) {
    const { value, locked, highlight } = state.current
    if (value !== last.current) {
      last.current = value
      applying.current = true
      try { instance.action(replaceAll(value)) } finally { applying.current = false }
    }
    instance.action(ctx => {
      const view = ctx.get(editorViewCtx)
      view.setProps({
        attributes: { role: 'textbox', 'aria-label': '成稿正文', 'aria-multiline': 'true', 'aria-readonly': String(locked), spellcheck: 'false', tabindex: '0' },
        editable: () => !state.current.locked,
        decorations: viewState => taskDecorations(viewState, highlight),
      })
      const target = highlight !== undefined && highlight !== located.current && view.dom.querySelector<HTMLElement>('.task-target')
      if (target) {
        target.scrollIntoView({ block: 'center' })
        target.focus({ preventScroll: true })
      }
      if (highlight === undefined || target) located.current = highlight
    })
  }

  useEffect(() => {
    let dead = false
    const instance = Editor.make().config(ctx => {
      ctx.set(rootCtx, root.current!)
      last.current = state.current.value
      ctx.set(defaultValueCtx, last.current)
      ctx.set(listenerConfigCtx, { debounce: 0 })
      ctx.update(editorViewOptionsCtx, options => ({
        ...options,
        nodeViews: { ...options.nodeViews, image: node => {
          const display = document.createElement('span')
          display.contentEditable = 'false'
          const picture = document.createElement('img')
          picture.alt = String(node.attrs.alt || '图片')
          picture.title = String(node.attrs.title || '')
          display.textContent = picture.alt
          const source = String(node.attrs.src ?? '')
          if (source.startsWith('materials/')) {
            void call<string | null>('draftImage', { projectId, source }).then(data => {
              if (data) { picture.src = data; display.replaceChildren(picture) }
            }).catch(() => {})
          }
          return { dom: display, ignoreMutation: () => true }
        } },
        editable: () => !state.current.locked,
        handleClick: (_view, _pos, event) => event.target instanceof Element && !!event.target.closest('a'),
        handleClickOn: (view, _pos, node, nodePos, event) => {
          if (state.current.locked || typeof node.attrs.checked !== 'boolean' || !(event.target instanceof Element)) return false
          const row = event.target.closest('li[data-item-type="task"]')
          if (!row || event.clientX > row.getBoundingClientRect().left + 20) return false
          view.dispatch(view.state.tr.setNodeMarkup(nodePos, undefined, { ...node.attrs, checked: !node.attrs.checked }))
          return true
        },
      }))
      ctx.get(listenerCtx).markdownUpdated((_ctx, markdown, previous) => {
        if (dead || previous == null || state.current.locked || markdown === last.current) return
        last.current = markdown
        if (!applying.current) state.current.onChange(markdown)
      })
    }).use(commonmark).use(gfm).use(listener)
    void instance.create().then(created => {
      if (dead) { void created.destroy(); return }
      editor.current = created
      synchronize(created)
      setReady(true)
    }).catch(issue => { if (!dead) state.current.onError(issue) })
    return () => {
      dead = true
      const ready = editor.current
      editor.current = undefined
      if (ready) void ready.destroy()
    }
  }, [])

  useEffect(() => {
    if (editor.current) synchronize(editor.current)
  }, [value, locked, highlight])

  const toolbar = [
    { label: '标题', icon: 'H', action: () => editor.current?.action(callCommand(wrapInHeadingCommand.key, 2)) },
    { label: '加粗', icon: 'B', action: () => editor.current?.action(callCommand(toggleStrongCommand.key)) },
    { label: '列表', icon: <Icon name="list" />, action: () => editor.current?.action(callCommand(wrapInBulletListCommand.key)) },
    { label: '待办', icon: <Icon name="box" />, action: () => editor.current?.action(insert('\n- [ ] 待办事项\n')) },
    { label: '表格', icon: <Icon name="table" />, action: () => editor.current?.action(callCommand(insertTableCommand.key, { row: 3, col: 2 })) },
  ]
  return <>
    <div className="editor-tools" role="group" aria-label="正文格式">
      {toolbar.map(tool => <button key={tool.label} type="button" onMouseDown={event => event.preventDefault()}
        disabled={locked || !ready} onClick={tool.action} aria-label={tool.label} title={tool.label}>{tool.icon}</button>)}
    </div>
    {!ready && <LoadingLines label="正在打开编辑器" />}
    <div className="milkdown-root" ref={root} data-empty={ready && empty && !locked} />
  </>
}
