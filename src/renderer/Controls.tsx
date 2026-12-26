import { useLayoutEffect, useRef, type ReactNode } from 'react'

const icons = {
  library: 'M4 5h16v14H4zM8 9h8m-8 4h8',
  actions: 'M5 4h14v16H5zM8 9l2 2 4-4m-6 8h8',
  share: 'M8 4h7l4 4v12H5V4h3m7 0v5h4m-10 4h6m-6 3h6',
  plus: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M18 6 6 18',
  rail: 'M3 5h18v14H3zM15 5v14',
  down: 'm7 10 5 5 5-5',
  arrow: 'M6 18 18 6m-9 0h9v9',
  settings: 'M5 6h14M5 12h14M5 18h14M9 4v4m6 2v4m-5 2v4',
  file: 'M7 3h7l5 5v13H7zM14 3v6h5m-8 4h4m-4 4h4',
  link: 'M9 15l6-6m-5-2 2-2a4 4 0 0 1 6 6l-2 2m-2 4-2 2a4 4 0 0 1-6-6l2-2',
  text: 'M5 5h14M5 10h14M5 15h14M5 20h9',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18zm0 4v5l3 2',
  muted: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18zM5 5l14 14',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1',
  box: 'M4 4h16v16H4z',
  table: 'M3 5h18v14H3zM3 10h18M3 14h18M9 5v14m6-14v14',
  check: 'm5 12 4 4 10-9',
}

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>
}

export function Feedback({ text, error = false, onClose }: { text: string; error?: boolean; onClose?: () => void }) {
  if (!text) return null
  return <div className={'feedback' + (error ? ' error' : '')}>
    <span role={error ? 'alert' : 'status'}>{text}</span>
    {onClose && <button className="icon-button" aria-label="关闭提示" onClick={onClose}><Icon name="close" /></button>}
  </div>
}

export function Modal({ title, label, busy, error, onClose, children }: {
  title: string; label?: string; busy?: boolean; error?: string; onClose: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector<HTMLElement>('[data-dialog-focus]')?.focus()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="modal" aria-label={label ?? title} aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}
    onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
    <section className="modal-body">
      <header className="modal-heading"><h2>{title}</h2>
        <button className="icon-button" aria-label="关闭弹窗" disabled={busy} onClick={onClose}><Icon name="close" /></button>
      </header>
      <Feedback text={error ?? ''} error />
      {children}
    </section>
  </dialog>
}

export function LoadingLines({ label }: { label: string }) {
  return <div className="loading-lines" role="status"><span className="sr-only">{label}</span><i /><i /><i /></div>
}
