import { concat, uint32 } from './bytes'
import { blockSize, byteLimit, ivLength, newIV, pad, unpad, type Options } from './modes'

export interface Binding extends Options { chat: string; epoch: string; from: number; id: string }
type Transform = (key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>, iv: Uint8Array<ArrayBuffer>, decrypt: boolean) => Promise<Uint8Array<ArrayBuffer>>

export async function seal(base: Uint8Array<ArrayBuffer>, b: Binding, input: Uint8Array<ArrayBuffer>, transform: Transform) {
  if (input.length > byteLimit(b.algorithm)) throw new Error('Превышен лимит размера сообщения')
  const size = blockSize(b.algorithm)
  const iv = newIV(b.mode, size)
  const ciphertext = await transform(base, pad(input, size, b.padding), iv, false)
  return concat(uint32(input.length), iv, ciphertext)
}

export async function open(base: Uint8Array<ArrayBuffer>, b: Binding, packet: Uint8Array<ArrayBuffer>, transform: Transform) {
  const size = blockSize(b.algorithm)
  const prefix = 4 + ivLength(b.mode, size)
  if (packet.length < prefix || packet.length > prefix + byteLimit(b.algorithm) + size) throw new Error('Некорректный размер пакета')
  const length = new DataView(packet.buffer, packet.byteOffset).getUint32(0)
  if (length > byteLimit(b.algorithm)) throw new Error('Превышен лимит размера сообщения')
  return unpad(await transform(base, packet.slice(prefix), packet.slice(4, prefix), true), size, b.padding, length)
}
