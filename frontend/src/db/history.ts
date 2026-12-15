import Dexie, { type EntityTable } from 'dexie'

import type { Message } from '../application/model'
export type { Message } from '../application/model'

export interface SessionKeys {
  id: string
  chat: string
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
    super('coursework-history-' + user)
    this.version(1).stores({ messages: 'id,[chat+time]', chunks: '[transfer+index],transfer' })
    this.version(2).stores({ messages: 'id,[chat+time],pending' })
    this.version(3).stores({ keys: 'id' })
    this.version(4).stores({ sessions: 'id,chat' })
    this.version(5).stores({ keys: null })
  }

  clearTransfer(transfer: string) { return this.chunks.where('transfer').equals(transfer).delete() }

  list(chat: string) {
    return this.messages.where('[chat+time]').between([chat, Dexie.minKey], [chat, Dexie.maxKey]).toArray()
  }

  last(chat: string) {
    return this.messages.where('[chat+time]').between([chat, Dexie.minKey], [chat, Dexie.maxKey]).last()
  }
}
