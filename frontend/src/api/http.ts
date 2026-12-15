import type { components } from '../generated/http'

export type User = components['schemas']['User']
export type Contact = components['schemas']['Contact']
export type Chat = components['schemas']['Chat']

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

let session = sessionStorage.getItem('coursework-session') ?? ''

export function sessionToken() { return session }
export function setSession(token: string) {
  session = token
  if (token) sessionStorage.setItem('coursework-session', token)
  else sessionStorage.removeItem('coursework-session')
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = session ? { Authorization: 'Bearer ' + session } : {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const options = body === undefined ? { headers } : {
    method: 'POST', headers, body: JSON.stringify(body),
  }
  let response: Response
  try { response = await fetch('/api/' + path, { ...options, signal: AbortSignal.timeout(12000) }) }
  catch { throw new Error('Сервер временно недоступен') }
  let data
  try { data = await response.json() } catch { throw new Error('Сервер временно недоступен') }
  if (!response.ok) throw new ApiError(response.status, data.error ?? 'Ошибка запроса')
  return data
}
