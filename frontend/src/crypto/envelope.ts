import { concat, encode, fromHex, uint32 } from './bytes'
import { hkdf } from './dh'
import { blockSize, byteLimit, ivLength, newIV, pad, unpad, type Options } from './modes'

export interface Binding extends Options { chat: string; epoch: string; from: number; id: string }
type Transform = (key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>, iv: Uint8Array<ArrayBuffer>, decrypt: boolean) => Promise<Uint8Array<ArrayBuffer>>

async function transferKeys(base: Uint8Array<ArrayBuffer>, b: Binding) {
  const context = JSON.stringify(['transfer-v1', b.chat, b.epoch, b.from, b.id, b.algorithm, b.mode, b.padding])
  const bytes = await hkdf(base, fromHex(b.id), context, 48)
  const mac = await crypto.subtle.importKey('raw', bytes.subarray(16), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
  return { key: bytes.slice(0, 16), mac, context: encode(context) }
}

export async function seal(base: Uint8Array<ArrayBuffer>, b: Binding, input: Uint8Array<ArrayBuffer>, transform: Transform) {
  if (input.length > byteLimit(b.algorithm)) throw new Error('Превышен лимит размера сообщения')
  const { key, mac, context } = await transferKeys(base, b)
  const size = blockSize(b.algorithm)
  const iv = newIV(b.mode, size)
  const ciphertext = await transform(key, pad(input, size, b.padding), iv, false)
  const body = concat(uint32(input.length), iv, ciphertext)
  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', mac, concat(context, body)))
  return concat(tag, body)
}

export async function open(base: Uint8Array<ArrayBuffer>, b: Binding, packet: Uint8Array<ArrayBuffer>, transform: Transform) {
  const size = blockSize(b.algorithm)
  const prefix = 4 + ivLength(b.mode, size)
  if (packet.length < 32 + prefix || packet.length > 32 + prefix + byteLimit(b.algorithm) + size) throw new Error('Некорректный размер пакета')
  const { key, mac, context } = await transferKeys(base, b)
  const body = packet.subarray(32)
  if (!await crypto.subtle.verify('HMAC', mac, packet.subarray(0, 32), concat(context, body))) {
    throw new Error('Проверка целостности сообщения не пройдена')
  }
  const length = new DataView(body.buffer, body.byteOffset).getUint32(0)
  if (length > byteLimit(b.algorithm)) throw new Error('Превышен лимит размера сообщения')
  return unpad(await transform(key, body.slice(prefix), body.slice(4, prefix), true), size, b.padding, length)
}
