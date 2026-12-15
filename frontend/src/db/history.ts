import Dexie, { type EntityTable } from 'dexie'

import type { Message } from '../application/model'
export type { Message } from '../application/model'

export interface SessionKeys {
  id: string
  chat: string
  readyAt?: number
  keys: { send: Uint8Array<ArrayBuffer>; receive: Uint8Array<ArrayBuffer> }
}

interface Chunk {
  transfer: string
  index: number
  data: Uint8Array<ArrayBuffer>
}

export class History extends Dexie {
  messages!: EntityTable<Message, 'id'>
  sessions!: EntityTable<SessionKeys, 'id'>
  chunks!: Dexie.Table<Chunk, [string, number]>

  constructor(user: number) {
    super('coursework-history-' + user, { chromeTransactionDurability: 'strict' })
    this.version(1).stores({ messages: 'id,[chat+time]', chunks: '[transfer+index],transfer' })
    this.version(2).stores({ messages: 'id,[chat+time],pending' })
    this.version(3).stores({ keys: 'id' })
    this.version(4).stores({ sessions: 'id,chat' })
    this.version(5).stores({ keys: null })
    this.version(6).stores({ sessions: 'id,chat,[chat+readyAt]' }).upgrade(tx =>
      tx.table('sessions').toCollection().modify({ readyAt: 0 }))
  }

  async confirmSession(chat: string, id: string) {
    await this.transaction('rw', this.sessions, async () => {
      const record = await this.sessions.get(id)
      if (!record) throw new Error('Сеансовый ключ не сохранён')
      if (record.readyAt !== undefined) return
      const last = await this.sessions.where('[chat+readyAt]').between([chat, 0], [chat, Dexie.maxKey], true, true).last()
      await this.sessions.update(id, { readyAt: Math.max(Date.now(), (last?.readyAt ?? 0) + 1) })
    })
  }

  async latestSession(chat: string) {
    const confirmed = await this.sessions.where('[chat+readyAt]').between([chat, 0], [chat, Dexie.maxKey], false, true).last()
    if (confirmed) return confirmed
    const legacy = await this.sessions.where('[chat+readyAt]').equals([chat, 0]).limit(2).toArray()
    return legacy.length === 1 ? legacy[0] : undefined
  }

  clearTransfer(transfer: string) { return this.chunks.where('transfer').equals(transfer).delete() }

  list(chat: string) {
    return this.messages.where('[chat+time]').between([chat, Dexie.minKey], [chat, Dexie.maxKey]).toArray()
  }

  last(chat: string) {
    return this.messages.where('[chat+time]').between([chat, Dexie.minKey], [chat, Dexie.maxKey]).last()
  }
}
