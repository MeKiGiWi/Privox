import Dexie, { type EntityTable } from 'dexie'

import type { Message } from '../application/model'
export type { Message } from '../application/model'

export interface OfflineKey { id: string; secret: bigint; publicKey: string }

interface Chunk {
  transfer: string
  index: number
  data: Uint8Array<ArrayBuffer>
}

export class History extends Dexie {
  messages!: EntityTable<Message, 'id'>
  keys!: EntityTable<OfflineKey, 'id'>
  chunks!: Dexie.Table<Chunk, [string, number]>

  constructor(user: number) {
    super('coursework-history-' + user)
    this.version(1).stores({ messages: 'id,[chat+time]', chunks: '[transfer+index],transfer' })
    this.version(2).stores({ messages: 'id,[chat+time],pending' })
    this.version(3).stores({ keys: 'id' })
  }

  clearTransfer(transfer: string) { return this.chunks.where('transfer').equals(transfer).delete() }

  list(chat: string) {
    return this.messages.where('[chat+time]').between([chat, Dexie.minKey], [chat, Dexie.maxKey]).toArray()
  }

  last(chat: string) {
    return this.messages.where('[chat+time]').between([chat, Dexie.minKey], [chat, Dexie.maxKey]).last()
  }
}
