import type { BlockCipher } from './block'
import { Camellia } from './camellia'
import { MacGuffin } from './macguffin'
import { random } from './bytes'

export const algorithms = ['Camellia', 'MacGuffin'] as const
export const modes = ['ECB', 'CBC', 'PCBC', 'CFB', 'OFB', 'CTR', 'RandomDelta'] as const
export const paddings = ['Zeros', 'ANSI-X923', 'PKCS7', 'ISO10126'] as const
export type Algorithm = typeof algorithms[number]
export type Mode = typeof modes[number]
export type Padding = typeof paddings[number]
export interface Options { algorithm: Algorithm; mode: Mode; padding: Padding }

export const makeCipher = (algorithm: Algorithm, key: Uint8Array) =>
  algorithm === 'Camellia' ? new Camellia(key) : new MacGuffin(key)
export const blockSize = (algorithm: Algorithm) => algorithm === 'Camellia' ? 16 : 8
export const ivLength = (mode: Mode, size: number) => mode === 'ECB' ? 0 : size
export const messageByteLimit = 50 * 1024 * 1024
export const byteLimit = (_algorithm: Algorithm) => messageByteLimit + 4 + 16384

export function newIV(mode: Mode, size: number) {
  const iv = random(ivLength(mode, size))
  if (mode === 'CTR') iv.fill(0, size - 4)
  if (mode === 'RandomDelta') iv[7] |= 1
  return iv
}

export function pad(input: Uint8Array, size: number, padding: Padding) {
  const count = padding === 'Zeros' ? (size - input.length % size) % size : size - input.length % size
  const out = new Uint8Array(input.length + count)
  out.set(input)
  if (padding === 'Zeros') return out
  if (padding === 'PKCS7') out.fill(count, input.length)
  if (padding === 'ISO10126') out.set(random(count - 1), input.length)
  out[out.length - 1] = count
  return out
}

export function unpad(data: Uint8Array, size: number, padding: Padding, length: number) {
  const count = data.length - length
  if (!Number.isSafeInteger(length) || length < 0 || data.length % size || count < 0 ||
      (padding === 'Zeros' ? count >= size : count < 1 || count > size || data.at(-1) !== count)) {
    throw new Error('Некорректная длина набивки')
  }
  for (let i = length; i < data.length; i++) {
    if ((padding === 'Zeros' && data[i] !== 0) ||
        (padding === 'ANSI-X923' && i < data.length - 1 && data[i] !== 0) ||
        (padding === 'PKCS7' && data[i] !== count)) throw new Error('Некорректная набивка')
  }
  return data.slice(0, length)
}

export const independent = (mode: Mode, decrypt: boolean) =>
  mode === 'ECB' || mode === 'CTR' || mode === 'RandomDelta' || (decrypt && (mode === 'CBC' || mode === 'CFB'))

export interface Segment {
  offset?: number
  previous?: Uint8Array
  progress?: (blocks: number) => void
}

export function transform(cipher: BlockCipher, mode: Mode, decrypt: boolean, data: Uint8Array,
    iv: Uint8Array, { offset = 0, previous, progress }: Segment = {}) {
  const size = cipher.blockSize
  const blocks = data.length / size
  if (!Number.isInteger(blocks) || iv.length !== ivLength(mode, size) || offset + blocks > 0x100000000 ||
      (offset !== 0 && !independent(mode, decrypt))) throw new Error('Некорректные параметры блоков')
  const out = new Uint8Array(data.length)
  let state = previous ?? iv
  const counter = iv.slice()
  const counterView = new DataView(counter.buffer)
  const start = mode === 'RandomDelta' ? counterView.getUint32(0) : 0
  const step = mode === 'RandomDelta' ? counterView.getUint32(4) : 1
  if (mode === 'RandomDelta' && !(step & 1)) throw new Error('Шаг Random Delta должен быть нечётным')
  const xor = (a: Uint8Array, b: Uint8Array) => a.map((v, i) => v ^ b[i])
  for (let i = 0; i < blocks; i++) {
    const input = data.subarray(i * size, (i + 1) * size)
    let result: Uint8Array
    switch (mode) {
      case 'ECB':
        result = decrypt ? cipher.decryptBlock(input) : cipher.encryptBlock(input)
        break
      case 'CBC':
        result = decrypt ? xor(cipher.decryptBlock(input), state) : cipher.encryptBlock(xor(input, state))
        state = decrypt ? input : result
        break
      case 'PCBC':
        result = decrypt ? xor(cipher.decryptBlock(input), state) : cipher.encryptBlock(xor(input, state))
        state = xor(input, result)
        break
      case 'CFB':
        result = xor(cipher.encryptBlock(state), input)
        state = decrypt ? input : result
        break
      case 'OFB':
        state = cipher.encryptBlock(state)
        result = xor(state, input)
        break
      case 'CTR':
      case 'RandomDelta':
        counterView.setUint32(mode === 'CTR' ? size - 4 : 0, start + Math.imul(i + offset, step))
        result = xor(cipher.encryptBlock(counter), input)
        break
    }
    out.set(result, i * size)
    if (i % 2048 === 2047) progress?.(i + 1)
  }
  progress?.(blocks)
  return out
}
