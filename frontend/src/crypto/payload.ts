import { concat, decode, encode, uint32 } from './bytes'

export interface Content {
  kind: 'text' | 'file'
  name: string
  mime: string
  bytes: Uint8Array<ArrayBuffer>
}

export function pack({ kind, name, mime, bytes }: Content) {
  const metadata = encode(JSON.stringify({ kind, name, mime }))
  if (metadata.length > 16384) throw new Error('Слишком длинное имя или тип файла')
  return concat(uint32(metadata.length), metadata, bytes)
}

export function unpack(input: Uint8Array<ArrayBuffer>): Content {
  if (input.length < 4) throw new Error('Пакет пуст')
  const prefix = new DataView(input.buffer, input.byteOffset).getUint32(0)
  if (prefix > 16384 || prefix + 4 > input.length) throw new Error('Некорректные метаданные файла')
  const data = JSON.parse(decode(input.subarray(4, prefix + 4)))
  if (!data || !['text', 'file'].includes(data.kind) || typeof data.name !== 'string' || typeof data.mime !== 'string') {
    throw new Error('Некорректные метаданные файла')
  }
  return { kind: data.kind, name: data.name, mime: data.mime, bytes: input.slice(prefix + 4) }
}
