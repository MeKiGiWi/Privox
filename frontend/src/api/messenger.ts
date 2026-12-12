import { liveQuery } from 'dexie'
import { api, ApiError, type Chat, type User } from './http'
import { base64, chunkBytes, unbase64, serverEvent, type Wire, type ServerWire, type IncomingFragment } from './wire'
import { concat, decode, encode, hex, random } from '../crypto/bytes'
import { byteLimit } from '../crypto/modes'
import { type Content } from '../crypto/payload'
import { type Binding } from '../crypto/envelope'
import { History, type OfflineKey } from '../db/history'
import type { Message } from '../application/model'
import { runCrypto } from '../workers/client'
import { KeySession, type ChatStatus } from '../application/keySession'

export type { ChatStatus }
export type Phase = 'Шифрование' | 'Отправка' | 'Получение' | 'Дешифрование'
export interface Progress { id: string; chat: string; phase: Phase; value: number }
type Keys = { send: Uint8Array<ArrayBuffer>; receive: Uint8Array<ArrayBuffer> }
type Session = KeySession
type Transfer = {
  id: string; chat: string; epoch: string; abort: AbortController;
  offline?: boolean;
  incoming?: { count: number; seen: Set<number>; acks: Set<string>; complete: boolean };
}
type Waiter = { key: string; finish: (error?: Error) => void }
type Hooks = { refresh: () => void; change: () => void; error: (message: string) => void }
const stopped = () => new DOMException('Передача отменена', 'AbortError')

export class Messenger {
  private readonly db: History
  private readonly status = new Map<string, Session>()
  private readonly progress = new Map<string, Progress>()
  private connected = false
  private ws?: WebSocket
  private socketAbort = new AbortController()
  private socketEpoch = ''
  private offlineKey?: OfflineKey
  private offlineReady = false
  private offlineIssue = ''
  private offlineInit?: AbortController
  private chatsLoaded = false

  private reconnect?: number
  private disposed = false
  private paused: Set<string>
  private joining = new Set<string>()
  private pumping = false
  private flushRequested = false
  private chats = new Map<string, Chat>()
  private transfers = new Map<string, Transfer>()
  private waiters = new Map<string, Waiter>()
  private chunks = Promise.resolve()
  private canceled = new Set<string>()

  constructor(private user: User, private hooks: Hooks) {
    this.db = new History(user.id)
    try { this.paused = new Set(JSON.parse(sessionStorage.getItem(this.storageKey) ?? '[]')) }
    catch { this.paused = new Set() }
    void this.db.chunks.clear().catch(() => hooks.error('Не удалось очистить временные фрагменты')).finally(() => this.connect())
  }

  async loadWorkspace() {
    const [contacts, chats] = await Promise.all([api<import('./http').Contact[]>('contacts'), api<Chat[]>('chats')])
    this.setChats(chats)
    return { contacts, chats }
  }

  contactAction(id: number, action: string) { return api('contacts', { id, action }) }
  createSecretChat(id: number, options: Pick<Chat, 'algorithm' | 'mode' | 'padding'>) { return api<{ id: string }>('chats', { id, ...options }) }
  direct(id: number) { return api<{ id: string }>('direct', { id }) }
  closeChat(id: string) { return api('close', { id }) }
  findUser(login: string) { return api<User>('users?login=' + encodeURIComponent(login)) }
  logout() { return api('logout', {}) }

  get snapshot() {
    return {
      connected: this.connected,
      status: Object.fromEntries([...this.status].map(([id, session]) => [id, session.status])) as Record<string, ChatStatus>,
      progress: [...this.progress.values()],
    }
  }

  watchHistory(chat: string) { return liveQuery(() => this.db.list(chat)) }
  watchLastMessages(chats: Chat[]) {
    return liveQuery(async () => Object.fromEntries(await Promise.all(
      chats.map(async chat => [chat.id, await this.db.last(chat.id)] as const),
    )))
  }

  private get storageKey() { return 'coursework-paused-' + this.user.id }

  private savePaused() { sessionStorage.setItem(this.storageKey, JSON.stringify([...this.paused])) }

  isPaused(chat: string) { return this.paused.has(chat) }

  pendingStatus(chat: Chat, message: Message) {
    if (this.progress.has(message.id)) return 'Отправляется'
    if (message.sendError) return 'Не отправлено'
    if (!this.connected) return 'Нет связи с сервером'
    if (this.paused.has(chat.id)) return 'Доставка приостановлена'
    const status = this.status.get(chat.id)?.status
    if (status === 'waiting' && !chat.offlinePublic) return 'Ждёт входа собеседника'
    if (status === 'waiting' && this.offlineIssue) return this.offlineIssue
    if (status === 'waiting' && !this.offlineReady) return 'Настраиваем офлайн-доставку'
    if (status !== 'ready' && status !== 'waiting') return 'Ждёт обмена ключами'
    return 'Ожидает отправки'
  }

  async retry(chat: Chat, message: Message) {
    if (!this.connected) throw new Error('Нет связи с сервером')
    const live = this.status.get(chat.id)
    if (live?.status === 'ready' && live.epoch === message.attemptedEpoch) {
      // A retry of the same message ID needs a fresh key.
      this.send({ type: 'rekey', chat: chat.id, epoch: live.epoch })
    } else {
      await this.db.messages.update(message.id, { attemptedEpoch: undefined, sendError: undefined })
      void this.flush()
    }
  }

  setChats(chats: Chat[]) {
    this.chatsLoaded = true
    this.chats = new Map(chats.map(c => [c.id, c]))
    for (const [id, session] of this.status) {
      if (!this.chats.has(id)) { this.invalidate(id); session.abort.abort(); this.status.delete(id) }
    }
    if (this.connected) for (const { id } of chats) {
      if (!this.paused.has(id) && !this.joining.has(id) && !this.status.has(id)) this.join(id)
    }
    this.hooks.change()
    void this.initializeOffline()
    void this.flush()
  }

  private connect() {
    if (this.disposed) return
    const url = new URL('/ws', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    this.socketAbort = new AbortController()
    this.offlineReady = false
    this.offlineIssue = ''
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onmessage = ({data}) => {
      if (this.ws !== ws || this.disposed) return
      try { this.event(serverEvent(JSON.parse(data))) }
      catch { this.hooks.error('Ошибка обработки события сервера') }
    }
    ws.onclose = event => {
      if (this.ws !== ws || this.disposed) return
      this.connected = false
      this.offlineReady = false
      this.socketAbort.abort(stopped())
      this.clearSessions()
      this.hooks.change()
      if (event.code === 4001) this.hooks.error('Аккаунт открыт в другой вкладке. Обновите страницу, чтобы подключиться.')
      else {
        this.hooks.refresh()
        this.reconnect = window.setTimeout(() => this.connect(), 1800)
      }
    }
  }

  private send(m: Wire) {
    if (!this.connected || this.ws?.readyState !== WebSocket.OPEN) throw new Error('Нет связи с сервером')
    this.ws.send(JSON.stringify(m))
  }

  private trySend(m: Wire) {
    try { this.send(m) } catch { /* The socket close handler invalidates the session. */ }
  }

  join(chat: string) {
    this.send({ type: 'join', chat })
    this.joining.add(chat)
    this.paused.delete(chat); this.savePaused()
  }

  leave(chat: string, both: boolean) {
    this.send({ type: both ? 'leave-both' : 'leave', chat })
    this.paused.add(chat); this.savePaused()
    this.invalidate(chat)
  }

  private clearSessions() {
    for (const chat of this.status.keys()) this.invalidate(chat)
    this.status.clear()
    this.joining.clear()
    for (const item of this.transfers.values()) this.cancel(item, false)
    this.canceled.clear()
  }

  dispose() {
    this.disposed = true
    this.connected = false
    this.socketAbort.abort(stopped())
    window.clearTimeout(this.reconnect)
    this.clearSessions()
    this.ws?.close()
    void this.chunks.finally(() => this.db.close())
  }

  private invalidate(chat: string) {
    this.status.get(chat)?.abort.abort(stopped())
    for (const item of this.transfers.values()) if (item.chat === chat && (!item.offline || !this.chats.has(chat))) this.cancel(item, false)
  }

  private peer(chat: Chat) { return chat.a === this.user.id ? chat.b : chat.a }

  private event(m: ServerWire) {
    if (m.type === 'connected') {
      this.connected = true
      this.socketEpoch = hex(random(24))
      this.hooks.change()
      if (this.chatsLoaded) this.setChats([...this.chats.values()])
      this.hooks.refresh()
      return
    }
    if (m.type === 'offline-ready') { this.offlineReady = true; void this.flush(); return }
    if (m.type === 'refresh') { this.hooks.refresh(); return }
    if (m.type === 'fragment' && !m.chat && m.ack) {
      this.trySend({ type: 'ack', ack: m.ack }); return
    }
    if (!m.chat || !m.epoch) {
      if (m.type === 'error') this.hooks.error('Действие недоступно. Обновите список чатов.')
      return
    }
    if (m.type === 'left' || m.type === 'waiting' || m.type === 'exchange') {
      this.invalidate(m.chat)
      const session = new KeySession(m.type, m.epoch)
      this.status.set(m.chat, session)
      this.joining.delete(m.chat)
      if (m.type === 'left') { this.paused.add(m.chat); this.savePaused() }
      if (m.type === 'exchange') void this.generate(m.chat, session)
      this.hooks.change()
      if (m.type === 'waiting') void this.flush()
      return
    }
    const cached = this.chats.get(m.chat)
    const offline = 'offline' in m && m.offline
    const chat = cached && offline && m.type === 'fragment' && m.public ? { ...cached, offlinePublic: m.public } : cached
    const session: Session | undefined = offline
      ? new KeySession('ready', m.epoch, this.socketAbort)
      : this.status.get(m.chat)
    if (!session || !chat || session.epoch !== m.epoch) {
      if (offline && m.type === 'fragment' && !chat) { this.ws?.close(); return }
      if (m.type === 'fragment' && m.ack) this.trySend({ type: 'ack', ack: m.ack })
      return
    }
    if (m.type === 'public' && m.public) { void this.derive(chat, session, m.public); return }
    if (m.type === 'ready' && session.keys) { session.status = 'ready'; this.hooks.change(); void this.flush(); return }
    if (m.type === 'error' || m.type === 'published' || m.type === 'received') {
      const suffix = m.type === 'received' ? 'received' : `publish:${m.index}`
      const waiter = this.waiters.get(m.id ?? '')
      if (waiter && (waiter.key === suffix || m.type === 'error')) {
        waiter.finish(m.type === 'error' ? new Error('Сервер отклонил передачу') : undefined)
      } else if (m.type === 'error') this.hooks.error('Сервер отклонил действие')
      return
    }
    if (!('id' in m) || !m.id) return
    if (m.type === 'cancel') {
      this.rememberCanceled(m.epoch, m.id)
      const transfer = this.transfers.get(m.id)
      if (transfer) {
        this.cancel(transfer, false)
        if (!transfer.incoming) this.removeQueued(transfer.id)
        this.hooks.error('Собеседник отменил передачу')
      }
      return
    }
    if (m.type === 'fragment') {
      this.chunks = this.chunks.then(() => this.fragment(chat, session, m)).catch(e => {
        this.trySend({ type: 'ack', ack: m.ack })
        const item = this.transfers.get(m.id!)
        if (item) this.cancel(item, true)
        this.hooks.error((e as Error).message)
      })
    }
  }

  private async initializeOffline() {
    const controller = this.socketAbort
    if (!this.connected || !this.chatsLoaded || this.offlineInit === controller) return
    this.offlineInit = controller
    try {
      const current = await this.db.keys.get('offline')
      if (current) this.offlineKey = current
      else {
        const generated = await runCrypto<Omit<OfflineKey, 'id'>>({ type: 'generate' }, controller.signal)
        this.offlineKey = { id: 'offline', ...generated }
        await this.db.keys.put(this.offlineKey)
      }
      controller.signal.throwIfAborted()
      await api('offline-key', { public: this.offlineKey.publicKey })
      controller.signal.throwIfAborted()
      this.send({ type: 'offline-listen', public: this.offlineKey.publicKey })
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = error instanceof ApiError && error.status === 409
          ? 'Офлайн-сообщения доступны в профиле браузера, где впервые настроен этот аккаунт'
          : (error as Error).message
        this.offlineIssue = error instanceof ApiError && error.status === 409
          ? 'Для офлайн-доставки открой исходный профиль' : 'Офлайн-доставка недоступна'
        this.hooks.change()
        this.hooks.error(message)
      }
    }
  }

  private async offlineKeys(chat: Chat, epoch: string, signal: AbortSignal) {
    if (!this.offlineKey || !chat.offlinePublic) throw new Error('Ключ офлайн-доставки недоступен')
    return runCrypto<Keys>({
      type: 'derive', secret: this.offlineKey.secret, publicKey: chat.offlinePublic, chat: chat.id,
      epoch, own: this.user.id, other: this.peer(chat),
    }, signal)
  }

  private async generate(chat: string, session: Session) {
    try {
      await session.generate(chat, publicKey => this.send({ type: 'public', chat, epoch: session.epoch, public: publicKey }))
    } catch (error) {
      if (!session.abort.signal.aborted) this.handshakeError(chat, error)
    }
  }

  private async derive(chat: Chat, session: Session, publicKey: string) {
    try {
      await session.derive(chat, this.user.id, this.peer(chat), publicKey,
        () => this.send({ type: 'ready', chat: chat.id, epoch: session.epoch }))
    } catch (error) {
      if (!session.abort.signal.aborted) this.handshakeError(chat.id, error)
    }
  }

  private handshakeError(chat: string, error: unknown) {
    this.hooks.error((error as Error).message)
    this.trySend({ type: 'leave', chat })
  }

  private bind(chat: Chat, session: Session, id: string, from: number): Binding {
    return { chat: chat.id, epoch: session.epoch, algorithm: chat.algorithm, mode: chat.mode, padding: chat.padding, from, id }
  }

  private update(item: Transfer, phase: Phase, value: number) {
    if (item.abort.signal.aborted) return
    this.progress.set(item.id, { id: item.id, chat: item.chat, phase, value })
    this.hooks.change()
  }

  private finish(item: Transfer) {
    if (this.transfers.get(item.id) !== item) return
    this.transfers.delete(item.id)
    this.progress.delete(item.id)
    this.hooks.change()
  }

  private rememberCanceled(epoch: string, id: string) {
    const key = epoch + id
    this.canceled.add(key)
    if (this.canceled.size > 8192) this.canceled.delete(this.canceled.values().next().value!)
  }

  private cancel(item: Transfer, notify: boolean) {
    item.abort.abort(stopped())
    this.rememberCanceled(item.epoch, item.id)
    if (notify) this.trySend({ type: 'cancel', offline: item.offline, chat: item.chat, epoch: item.epoch, id: item.id })
    if (item.incoming && notify) this.ackOffline(item)
    if (item.incoming) void this.db.clearTransfer(item.epoch + item.id).catch(() => this.hooks.error('Не удалось удалить фрагменты'))
    this.finish(item)
  }

  abort(id: string) {
    const item = this.transfers.get(id)
    if (item) this.cancel(item, true)
    if (!item?.incoming) this.removeQueued(id)
  }

  private removeQueued(id: string) {
    void this.db.messages.where('id').equals(id).filter(message => message.pending === 1).delete()
      .catch(() => this.hooks.error('Не удалось убрать сообщение из очереди'))
  }

  async enqueue(chat: Chat, text: string, file?: File) {
    const size = file?.size ?? encode(text).length
    const name = file?.name ?? '', mime = file?.type ?? ''
    const kind = file ? 'file' : 'text'
    const metadata = encode(JSON.stringify({ kind, name, mime })).length
    if (metadata > 16384 || size + metadata + 4 > byteLimit(chat.algorithm)) throw new Error('Превышен лимит размера сообщения')
    await this.db.messages.add({
      id: hex(random(16)), chat: chat.id, from: this.user.id, time: Date.now(),
      kind, name, mime, text: file ? undefined : text,
      fileBytes: file ? new Uint8Array(await file.arrayBuffer()) : undefined, pending: 1,
    })
    void this.flush()
  }

  private async flush() {
    if (this.disposed || !this.connected) return
    if (this.pumping) { this.flushRequested = true; return }
    this.pumping = true
    try {
      while (this.connected && !this.disposed) {
        const local = await this.db.messages.where('pending').equals(1).filter(message => {
          const session = this.status.get(message.chat)
          const chat = this.chats.get(message.chat)
          if (!chat || this.paused.has(chat.id)) return false
          if (session?.status === 'ready' && !session.abort.signal.aborted) return session.epoch !== message.attemptedEpoch
          return this.canStoreOffline(chat) && this.socketEpoch !== message.attemptedEpoch
        }).sortBy('time').then(messages => messages[0])
        if (!local || this.disposed) break
        const session = this.status.get(local.chat)
        const chat = this.chats.get(local.chat)
        if (!chat || this.paused.has(chat.id)) continue
        const live = session?.status === 'ready' && !session.abort.signal.aborted ? session : undefined
        if (!live && !this.canStoreOffline(chat)) continue
        try { await this.deliver(chat, live, local) }
        catch (error) { if (!this.disposed) this.hooks.error((error as Error).message) }
      }
    } catch (error) { if (!this.disposed) this.hooks.error((error as Error).message) }
    finally {
      this.pumping = false
      if (this.flushRequested) { this.flushRequested = false; void this.flush() }
    }
  }

  private wait(item: Transfer, key: string, timeout: number) {
    return new Promise<void>((resolve, reject) => {
      const signal = item.abort.signal
      if (signal.aborted) { reject(signal.reason); return }
      const timer = window.setTimeout(() => finish(new Error('Собеседник или сервер не подтвердил передачу')), timeout)
      const abort = () => finish(signal.reason)
      const finish = (error?: Error) => {
        window.clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.waiters.delete(item.id)
        if (error) reject(error)
        else resolve()
      }
      signal.addEventListener('abort', abort, { once: true })
      this.waiters.set(item.id, { key, finish })
    })
  }

  private canStoreOffline(chat: Chat) {
    return this.offlineReady && !!chat.offlinePublic && this.status.get(chat.id)?.status === 'waiting'
  }

  private async deliver(chat: Chat, live: Session | undefined, local: Message) {
    const { id } = local
    const session: Session = live ?? new KeySession('ready', hex(random(24)), this.socketAbort)
    const item: Transfer = { id, chat: chat.id, epoch: session.epoch, offline: !live, abort: new AbortController() }
    const signal = item.abort.signal
    this.transfers.set(id, item)
    try {
      this.update(item, 'Шифрование', 0)
      if (!await this.db.messages.update(id, { attemptedEpoch: live ? session.epoch : this.socketEpoch, sendError: undefined })) return
      const bytes = local.fileBytes?.slice() ??
        (local.file ? new Uint8Array(await local.file.arrayBuffer()) : encode(local.text ?? ''))
      signal.throwIfAborted()
      const content: Content = { kind: local.kind, name: local.name, mime: local.mime, bytes }
      const keys = live?.keys ?? await this.offlineKeys(chat, session.epoch, signal)
      const packet = await runCrypto<Uint8Array<ArrayBuffer>>({
        type: 'encrypt', base: keys.send, binding: this.bind(chat, session, id, this.user.id), content,
      }, signal, value => this.update(item, 'Шифрование', value), [content.bytes.buffer])
      signal.throwIfAborted()
      const count = Math.ceil(packet.length / chunkBytes)
      this.update(item, 'Отправка', 0)
      const route = { chat: chat.id, epoch: session.epoch, id, offline: item.offline }
      for (let index = 0; index < count; index++) {
        signal.throwIfAborted()
        this.send({ type: 'fragment', ...route, index, count, data: base64(packet.subarray(index * chunkBytes, (index + 1) * chunkBytes)) })
        await this.wait(item, `publish:${index}`, 10000)
        this.update(item, 'Отправка', (index + 1) / count)
      }
      if (!item.offline) await this.wait(item, 'received', 90000)
      await this.db.messages.update(id, { pending: undefined, attemptedEpoch: undefined, stored: item.offline ? true : undefined })
    } catch (error) {
      if (!signal.aborted) {
        await this.db.messages.update(id, { sendError: (error as Error).message })
        this.cancel(item, true)
        throw error
      }
    } finally { this.finish(item) }
  }

  private message(chat: string, id: string, from: number, content: Content): Message {
    const data = { id, chat, from, time: Date.now(), kind: content.kind, name: content.name, mime: content.mime }
    if (content.kind === 'text') return { ...data, text: decode(content.bytes) }
    return { ...data, fileBytes: content.bytes }
  }

  private async fragment(chat: Chat, session: Session, m: IncomingFragment) {
    const id = m.id!
    const ack = () => this.trySend({ type: 'ack', ack: m.ack })
    const route = { chat: chat.id, epoch: session.epoch, id, offline: m.offline }
    const from = this.peer(chat)
    const transferKey = route.epoch + id
    if (session.abort.signal.aborted || session.status !== 'ready' || (!m.offline && !session.keys) || this.canceled.has(transferKey)) { ack(); return }
    if (m.from !== from || !m.count || m.index === undefined || m.index < 0 || m.index >= m.count || !m.data ||
        m.count > Math.ceil((byteLimit(chat.algorithm) + 64) / chunkBytes)) {
      ack(); this.trySend({ type: 'cancel', ...route }); return
    }

    const existing = await this.db.messages.get(id)
    if (session.abort.signal.aborted || this.canceled.has(transferKey)) { ack(); return }
    if (existing) {
      ack()
      if (!m.offline && existing.chat === chat.id && existing.from === from) this.trySend({ type: 'received', ...route })
      return
    }
    let item = this.transfers.get(id)
    if (m.offline && item?.incoming && item.epoch !== m.epoch) { this.cancel(item, true); item = undefined }
    if (!item) {
      if ([...this.transfers.values()].filter(t => t.incoming).length >= 4) { ack(); this.trySend({ type: 'cancel', ...route }); return }
      item = { ...route, abort: new AbortController(), incoming: { count: m.count, seen: new Set(), acks: new Set(), complete: false } }
      this.transfers.set(id, item)
      const current = item
      const timeout = window.setTimeout(() => {
        if (this.transfers.get(id) === current) { this.cancel(current, true); this.hooks.error('Время получения истекло') }
      }, 90000)
      current.abort.signal.addEventListener('abort', () => window.clearTimeout(timeout), { once: true })
    }
    if (item.chat !== chat.id || item.epoch !== session.epoch || item.incoming?.count !== m.count) { ack(); return }
    const receipt = item.incoming!
    const signal = item.abort.signal
    if (m.offline && m.ack) receipt.acks.add(m.ack)
    if (receipt.complete || receipt.seen.has(m.index)) { if (!m.offline) ack(); return }
    const data = unbase64(m.data)
    await this.db.chunks.put({ transfer: transferKey, index: m.index, data })
    if (signal.aborted) { await this.db.clearTransfer(transferKey); ack(); return }
    receipt.seen.add(m.index)
    this.update(item, 'Получение', receipt.seen.size / receipt.count)
    if (!m.offline) ack()
    if (receipt.seen.size === receipt.count) {
      receipt.complete = true
      void this.complete(chat, session, item, from, transferKey)
    }
  }

  private ackOffline(item: Transfer) {
    for (const ack of item.incoming?.acks ?? []) this.trySend({ type: 'ack', ack })
  }

  private async complete(chat: Chat, session: Session, item: Transfer, from: number, transferKey: string) {
    const signal = item.abort.signal
    try {
      const parts = await this.db.chunks.where('transfer').equals(transferKey).sortBy('index')
      signal.throwIfAborted()
      const packet = concat(...parts.map(part => part.data))
      this.update(item, 'Дешифрование', 0)
      const keys = item.offline ? await this.offlineKeys(chat, session.epoch, signal) : session.keys!
      const content = await runCrypto<Content>({
        type: 'decrypt', base: keys.receive, binding: this.bind(chat, session, item.id, from), packet,
      }, signal, value => this.update(item, 'Дешифрование', value), [packet.buffer])
      await this.db.transaction('rw', this.db.messages, this.db.chunks, async () => {
        signal.throwIfAborted()
        await this.db.messages.add(this.message(chat.id, item.id, from, content))
        await this.db.clearTransfer(transferKey)
        signal.throwIfAborted()
      })
      if (item.offline) this.ackOffline(item)
      else this.trySend({ type: 'received', chat: chat.id, epoch: session.epoch, id: item.id })
    } catch (error) {
      if (!signal.aborted) { this.cancel(item, true); this.hooks.error((error as Error).message) }
    } finally {
      this.finish(item)
      item.abort.abort(stopped())
    }
  }
}
