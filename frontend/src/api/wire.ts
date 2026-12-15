import Ajv from 'ajv/dist/2020'
import wireSchema from '../generated/WireSchema.json'
import type { ServerEvent, ClientEvent, IncomingFragment } from '../generated/wire'

export const chunkBytes = 65536
export type Wire = ClientEvent
export type ServerWire = ServerEvent
export type { IncomingFragment }
const ajv = new Ajv({ allErrors: true }).addSchema(wireSchema)
const validate = ajv.compile({ $ref: `${wireSchema.$id}#/$defs/ServerEvent` })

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
