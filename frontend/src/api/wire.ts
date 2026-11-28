export const chunkBytes = 65536
export interface Wire {
  type: string
  offline?: boolean
  chat?: string
  epoch?: string
  id?: string
  from?: number
  public?: string
  index?: number
  count?: number
  data?: string
  ack?: string
}

export function base64(bytes: Uint8Array) {
  let value = ''
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(value)
}

export function unbase64(value: string) {
  return Uint8Array.from(atob(value), c => c.charCodeAt(0))
}
