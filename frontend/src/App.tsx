import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { liveQuery } from 'dexie'
import { api, ApiError, type Chat, type Contact, type User } from './api/http'
import { Messenger, type ChatStatus } from './api/messenger'
import { Conversation } from './Conversation'
import { ProgressRow } from './ProgressRow'
import { AddContactDialog, SidebarDialog } from './SidebarDialog'
import { algorithms, modes, paddings, type Options } from './crypto/modes'
import type { Message } from './db/history'

export function App() {
  const [user, setUser] = useState<User | null>()
  const [error, setError] = useState('')
  const [register, setRegister] = useState(false)
  const [login, setLogin] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    void api<User>('me').then(setUser, error => {
      if (!(error instanceof ApiError && error.status === 401)) setError(error.message)
      setUser(null)
    })
  }, [])
  const authenticate = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true); setError('')
    try {
      await api(register ? 'register' : 'login', { login, password })
      setPassword('')
      if (register) setRegister(false)
      else setUser(await api<User>('me'))
    } catch (error) { setError((error as Error).message) }
    finally { setBusy(false) }
  }
  if (user === undefined) return <main className="auth"><p>Загрузка…</p></main>
  if (user) return <Workspace key={user.id} user={user} onLogout={() => setUser(null)} />
  return <main className="auth">
    <section className="card auth-card">
      <h1>{register ? 'Регистрация' : 'Вход'}</h1>
      <p className="muted">Секретные чаты</p>
      <form className="stack" onSubmit={authenticate}>
        <label>Логин<input value={login} onChange={e => setLogin(e.target.value)} minLength={3} maxLength={32} autoComplete="username" required /></label>
        <label>Пароль<input value={password} onChange={e => setPassword(e.target.value)} type="password" minLength={8} maxLength={72} autoComplete={register ? 'new-password' : 'current-password'} required /></label>
        {error && <p role="alert" className="error">{error}</p>}
        <button className="primary" disabled={busy}>{register ? 'Зарегистрироваться' : 'Войти'}</button>
        <button type="button" disabled={busy} onClick={() => { setRegister(!register); setError('') }}>{register ? 'Ко входу' : 'Создать аккаунт'}</button>
      </form>
    </section>
  </main>
}

const initialOptions: Options = { algorithm: 'Camellia', mode: 'CTR', padding: 'PKCS7' }
const connectionLabels: Record<ChatStatus, string> = {
  left: 'Доставка приостановлена', waiting: 'Собеседник офлайн', exchange: 'Защищаем соединение…', ready: 'На связи',
}

function Workspace({ user, onLogout }: { user: User; onLogout: () => void }) {
  const [contacts, setContacts] = useState<Contact[]>([])
  const [chats, setChats] = useState<Chat[]>([])
  const [selected, setSelected] = useState('')
  const [view, setView] = useState<'chats' | 'contacts'>('chats')
  const [menuOpen, setMenuOpen] = useState(false)
  const [modal, setModal] = useState<'profile' | 'add'>()
  const menu = useRef<HTMLDivElement>(null)
  const [lastMessages, setLastMessages] = useState<Record<string, Message | undefined>>({})
  const [search, setSearch] = useState('')
  const [result, setResult] = useState<{ query: string; user?: User; error?: string }>()
  const [target, setTarget] = useState<Contact>()
  const [options, setOptions] = useState(initialOptions)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [, setRevision] = useState(0)
  const messenger = useRef<Messenger | null>(null)
  const requests = useRef(0)
  const report = useCallback((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) { onLogout(); return }
    setError(error instanceof Error ? error.message : String(error))
  }, [onLogout])

  const refresh = useCallback(async () => {
    const current = messenger.current
    const serial = ++requests.current
    try {
      const [nextContacts, nextChats] = await Promise.all([api<Contact[]>('contacts'), api<Chat[]>('chats')])
      if (!current || current !== messenger.current || serial !== requests.current) return
      setContacts(nextContacts); setChats(nextChats)
      current.setChats(nextChats)
    } catch (error) {
      if (current && current === messenger.current) report(error)
    }
  }, [report])

  useEffect(() => {
    const client = new Messenger(user, {
      refresh: () => void refresh(),
      change: () => setRevision(value => value + 1),
      error: report,
    })
    messenger.current = client
    void refresh()
    return () => { messenger.current = null; client.dispose() }
  }, [user, refresh, report])

  const action = async (fn: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await fn() } catch (error) { report(error) }
    finally { setBusy(false) }
  }
  const contactAction = (id: number, actionName: string) => action(async () => {
    await api('contacts', { id, action: actionName }); await refresh()
  })
  const current = messenger.current
  useEffect(() => {
    if (!current) return
    const subscription = liveQuery(async () => Object.fromEntries(await Promise.all(
      chats.map(async chat => [chat.id, await current.db.last(chat.id)] as const),
    ))).subscribe({ next: setLastMessages, error: report })
    return () => subscription.unsubscribe()
  }, [current, chats, report])
  const active = chats.find(chat => chat.id === selected)
  const status = active ? current?.status.get(active.id)?.status ?? (current?.isPaused(active.id) ? 'left' : 'exchange') : 'left'

  const query = search.trim().toLowerCase()
  useEffect(() => {
    if (query.length < 3 || view !== 'chats') return
    let stale = false
    const timer = window.setTimeout(async () => {
      try {
        const user = await api<User>('users?login=' + encodeURIComponent(query))
        if (!stale) setResult({ query, user })
      } catch (error) {
        if (stale) return
        if (error instanceof ApiError && error.status === 401) report(error)
        else setResult({ query, error: (error as Error).message })
      }
    }, 180)
    return () => { stale = true; window.clearTimeout(timer) }
  }, [query, view, report])

  useEffect(() => {
    if (!menuOpen) return
    const outside = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false)
        menu.current?.querySelector('button')?.focus()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [menuOpen])

  const selectChat = (id: string) => { setSelected(id); setView('chats'); setSearch(''); setResult(undefined) }
  const createChat = async (contact: Contact, settings: Options) => {
    const { id } = await api<{ id: string }>('chats', { id: contact.id, ...settings })
    setTarget(undefined); selectChat(id); await refresh()
  }
  const writeTo = (person: User) => void action(async () => {
    const { id } = await api<{ id: string }>('direct', { id: person.id })
    selectChat(id); await refresh()
  })
  const add = async (login: string) => {
    setError('')
    const person = await api<User>('users?login=' + encodeURIComponent(login))
    await api('contacts', { id: person.id, action: 'request' })
    setModal(undefined); await refresh()
  }

  const sections = [
    ['contact', 'Контакты'], ['incoming', 'Входящие запросы'], ['outgoing', 'Исходящие запросы'],
  ] as const
  const hasRequests = contacts.some(contact => contact.status === 'incoming')
  const matches = chats.filter(chat => chat.peer.toLowerCase().includes(query))
    .sort((a, b) => (lastMessages[b.id]?.time ?? 0) - (lastMessages[a.id]?.time ?? 0))
  const found = result?.query === query && !matches.some(chat => chat.peer === result.user?.login) ? result.user : undefined
  const connection = current?.connected ? 'В сети' : 'Нет соединения'

  return <div className="shell">
    {error && <div className="notice" role="alert"><span>{error}</span><button aria-label="Скрыть ошибку" onClick={() => setError('')}>×</button></div>}
    <div className={active && view === 'chats' ? 'layout has-chat' : 'layout'}>
      <aside className="sidebar" aria-label={view === 'chats' ? 'Список чатов' : 'Контакты'}>
        {view === 'chats' ? <>
          <div className="sidebar-header">
            <div className="navigation" ref={menu}>
              <button className="icon-button nav-toggle" type="button" aria-label="Главное меню" aria-expanded={menuOpen}
                onClick={() => setMenuOpen(!menuOpen)}>
                <span className="menu-icon" aria-hidden="true" />
                {hasRequests && <span className="request-dot" aria-hidden="true" />}
              </button>
              {menuOpen && <div className="navigation-menu" role="group" aria-label="Главное меню">
                <button onClick={() => { setMenuOpen(false); setModal('profile') }}>Профиль</button>
                <button onClick={() => { setMenuOpen(false); setView('contacts'); setSearch(''); setResult(undefined) }}>Контакты
                  {hasRequests && <span className="request-dot" aria-label="Есть запросы" />}
                </button>
              </div>}
            </div>
            <div className="search-field">
              <span className="search-icon" aria-hidden="true" />
              <input aria-label="Поиск" placeholder="Поиск" autoComplete="off" value={search}
                onChange={event => setSearch(event.target.value)} />
              {search && <button className="search-clear" type="button" aria-label="Очистить поиск"
                onClick={() => { setSearch(''); setResult(undefined) }}>×</button>}
            </div>
          </div>
          <section className="chat-list sidebar-scroll" aria-label="Активные чаты">
            {!query && !chats.length && <p className="muted sidebar-empty">Чатов пока нет</p>}
            {matches.map(chat => {
              const last = lastMessages[chat.id]
              const parameters = `${chat.algorithm} · ${chat.mode} · ${chat.padding}`
              const preview = last?.kind === 'file' ? last.name : last?.text
              return <button key={chat.id} aria-label={`${chat.peer} · ${parameters}`}
                className={chat.id === selected ? 'chat-link selected' : 'chat-link'} onClick={() => selectChat(chat.id)}>
                <span className="avatar" aria-hidden="true">{chat.peer[0].toUpperCase()}</span>
                <span className="chat-preview"><strong>{chat.peer}</strong><small>{preview || 'Секретный чат'}</small></span>
              </button>
            })}
            {found && <div className="search-result">
              <span className="avatar" aria-hidden="true">{found.login[0].toUpperCase()}</span>
              <strong>{found.login}</strong>
              <button disabled={busy} onClick={() => writeTo(found)}>Написать</button>
            </div>}
            {query.length >= 3 && !matches.length && !found && <p className="muted sidebar-empty" role="status">
              {result?.query === query ? result.error : 'Ищем…'}
            </p>}
          </section>
        </> : <>
          <div className="sidebar-header">
            <button className="icon-button nav-toggle" aria-label="Назад из контактов" onClick={() => setView('chats')}>←</button>
            <h2>Контакты</h2>
          </div>
          <div className="sidebar-scroll contact-list">
            {sections.map(([value, label]) => {
              const entries = contacts.filter(c => c.status === value)
              if (value !== 'contact' && !entries.length) return null
              return <section className="group" key={value}>
                {value !== 'contact' && <h2>{label}</h2>}
                {!entries.length && <p className="muted">Контактов пока нет</p>}
                {entries.map(contact => <div className="contact-row" key={contact.id}>
                  <div className="contact-identity">
                    <span className="avatar" aria-hidden="true">{contact.login[0].toUpperCase()}</span>
                    {value === 'contact'
                      ? <button className="contact-name" onClick={() => writeTo(contact)}>{contact.login}</button>
                      : <strong>{contact.login}</strong>}
                  </div>
                  <div className="actions">
                    {value === 'contact' && <details className="chat-menu">
                      <summary aria-label={`Действия контакта ${contact.login}`}>⋯</summary>
                      <div className="chat-menu-items">
                        <button disabled={busy} onClick={() => { setOptions(initialOptions); setTarget(contact) }}>Новый секретный чат</button>
                        <button disabled={busy} onClick={() => void contactAction(contact.id, 'remove')}>Удалить</button>
                      </div>
                    </details>}
                    {value === 'incoming' && <><button disabled={busy} onClick={() => void contactAction(contact.id, 'accept')}>Принять</button>
                      <button disabled={busy} onClick={() => void contactAction(contact.id, 'reject')}>Отклонить</button></>}
                    {value === 'outgoing' && <button disabled={busy} onClick={() => void contactAction(contact.id, 'withdraw')}>Отозвать</button>}
                  </div>
                </div>)}
              </section>
            })}
          </div>
          <button className="contact-add" aria-label="Добавить контакт" onClick={() => setModal('add')}>+</button>
        </>}
        <span className={current?.connected ? 'connection-dot online' : 'connection-dot'} role="status" aria-label={connection} title={connection} />
      </aside>
      {active && current ? <main className="main" key={active.id}>
        <div className="chat-heading">
          <div className="chat-identity">
            <button className="back" aria-label="Назад к чатам" onClick={() => { setSelected(''); setView('chats') }}>‹</button>
            <span className="avatar" aria-hidden="true">{active.peer[0].toUpperCase()}</span>
            <div><h2>{active.peer}</h2><p role="status">{current.connected ? connectionLabels[status] : 'Нет соединения'}</p></div>
          </div>
          <details className="chat-menu">
            <summary aria-label="Действия чата">⋯</summary>
            <div className="chat-menu-items">
              <p className="muted">{active.algorithm} · {active.mode} · {active.padding}</p>
              {status === 'left'
                ? <button disabled={!current.connected} onClick={() => { try { current.join(active.id) } catch (e) { report(e) } }}>Возобновить доставку</button>
                : <><button disabled={!current.connected} onClick={() => { try { current.leave(active.id, false) } catch (e) { report(e) } }}>Отключиться</button>
                  <button disabled={!current.connected} onClick={() => { try { current.leave(active.id, true) } catch (e) { report(e) } }}>Отключить обоих</button></>}
              <button className="danger" disabled={busy} onClick={() => void action(async () => {
                if (!window.confirm('Закрыть секретный чат для обоих участников?')) return
                await api('close', { id: active.id }); setSelected(''); await refresh()
              })}>Закрыть чат</button>
            </div>
          </details>
        </div>
        <Conversation chat={active} client={current} user={user.id} report={report} />
      </main> : <main className="empty"><p>Выберите чат или найдите пользователя</p></main>}
    </div>
    {current && [...current.progress.values()].some(p => p.chat !== active?.id) && <div className="floating card">
      {[...current.progress.values()].filter(p => p.chat !== active?.id).map(item =>
        <ProgressRow key={item.id} item={item} cancel={() => current.abort(item.id)} />)}
    </div>}
    {modal === 'add' && <AddContactDialog onAdd={add} close={() => setModal(undefined)} />}
    {modal === 'profile' && <SidebarDialog title="Профиль" close={() => setModal(undefined)}>
      <div className="profile-info">
        <span className="avatar" aria-hidden="true">{user.login[0].toUpperCase()}</span>
        <div><strong>@{user.login}</strong><p className="muted">{connection}</p></div>
      </div>
      <button className="danger" disabled={busy} onClick={() => void action(async () => { await api('logout', {}); onLogout() })}>Выйти</button>
    </SidebarDialog>}
    {target && <div className="overlay">
      <section className="card dialog" role="dialog" aria-modal="true" aria-label="Создание секретного чата">
        <h2>Секретный чат с {target.login}</h2>
        <form className="stack" onSubmit={event => {
          event.preventDefault()
          void action(() => createChat(target, options))
        }}>
          <label>Алгоритм<select value={options.algorithm} onChange={e => setOptions({ ...options, algorithm: e.target.value as Options['algorithm'] })}>
            {algorithms.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Режим<select value={options.mode} onChange={e => setOptions({ ...options, mode: e.target.value as Options['mode'] })}>
            {modes.map(value => <option key={value}>{value}</option>)}</select></label>
          <label>Набивка<select value={options.padding} onChange={e => setOptions({ ...options, padding: e.target.value as Options['padding'] })}>
            {paddings.map(value => <option key={value}>{value}</option>)}</select></label>
          <div className="actions"><button className="primary" disabled={busy}>Создать чат</button><button type="button" disabled={busy} onClick={() => setTarget(undefined)}>Закрыть</button></div>
        </form>
      </section>
    </div>}
  </div>
}

