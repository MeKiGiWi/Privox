import { useEffect, useRef, useState, type ReactNode } from 'react'

export function SidebarDialog({ title, close, children }: {
  title: string; close: () => void; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  return <dialog className="card dialog sidebar-dialog" ref={ref} aria-label={title} onCancel={close}>
    <div className="dialog-heading">
      <h2>{title}</h2>
      <button type="button" className="icon-button" onClick={close} aria-label="Закрыть окно">×</button>
    </div>
    {children}
  </dialog>
}

export function AddContactDialog({ onAdd, close }: {
  onAdd: (login: string) => Promise<void>; close: () => void
}) {
  const [login, setLogin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  return <SidebarDialog title="Добавить контакт" close={close}>
    <form className="stack" onSubmit={async event => {
      event.preventDefault()
      setBusy(true); setError('')
      try { await onAdd(login.trim()) }
      catch (error) { setError((error as Error).message) }
      finally { setBusy(false) }
    }}>
      <label>Логин пользователя
        <input autoFocus required minLength={3} maxLength={32} value={login}
          onChange={event => setLogin(event.target.value)} autoComplete="off" placeholder="Например, bob" />
      </label>
      {error && <p role="alert" className="error">{error}</p>}
      <button className="primary" disabled={busy || login.trim().length < 3}>Добавить</button>
    </form>
  </SidebarDialog>
}
