export const encode = (text: string) => new TextEncoder().encode(text)
export const decode = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
export const random = (length: number) => crypto.getRandomValues(new Uint8Array(length))
export const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
export function fromHex(text: string) {
  if (text.length % 2 || /[^0-9a-f]/i.test(text)) throw new Error('Некорректная hex-строка')
  return Uint8Array.from(text.match(/../g) ?? [], b => Number.parseInt(b, 16))
}

export function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of parts) { out.set(part, offset); offset += part.length }
  return out
}

export function uint32(n: number) {
  const result = new Uint8Array(4)
  new DataView(result.buffer).setUint32(0, n)
  return result
}
