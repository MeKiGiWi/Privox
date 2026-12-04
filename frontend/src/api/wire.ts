import Ajv from 'ajv/dist/2020'
import serverEventSchema from '../generated/ServerEvent.json'
import type { ServerWire, Wire, IncomingFragment } from '../generated/wire'

export const chunkBytes = 65536
export type { Wire, ServerWire, IncomingFragment }
const validate = new Ajv({ allErrors: true }).compile(serverEventSchema)

export function serverEvent(value: unknown): ServerWire {
  if (!validate(value)) throw new Error('Некорректное событие сервера')
  return value as unknown as ServerWire
}

export function base64(bytes: Uint8Array) {
  let value = ''
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(value)
}

export function unbase64(value: string) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0))
}
