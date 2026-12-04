import type { Chat } from '../api/http'
import { runCrypto } from '../workers/client'

export type ChatStatus = 'left' | 'waiting' | 'exchange' | 'ready'
export type DirectionKeys = { send: Uint8Array<ArrayBuffer>; receive: Uint8Array<ArrayBuffer> }

export class KeySession {
  secret?: bigint
  keys?: DirectionKeys

  constructor(public status: ChatStatus, readonly epoch: string, readonly abort = new AbortController()) {}

  async generate(chat: string, publish: (publicKey: string) => void) {
    const key = await runCrypto<{ secret: bigint; publicKey: string }>({ type: 'generate' }, this.abort.signal)
    this.abort.signal.throwIfAborted()
    this.secret = key.secret
    publish(key.publicKey)
  }

  async derive(chat: Chat, own: number, other: number, publicKey: string, ready: () => void) {
    if (this.secret === undefined) return
    const secret = this.secret
    this.secret = undefined
    this.keys = await runCrypto<DirectionKeys>({
      type: 'derive', secret, publicKey, chat: chat.id, epoch: this.epoch, own, other,
    }, this.abort.signal)
    this.abort.signal.throwIfAborted()
    ready()
  }
}
