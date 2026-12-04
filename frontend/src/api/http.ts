import type { components } from '../generated/http'

export type User = components['schemas']['User']
export type Contact = components['schemas']['Contact']
export type Chat = components['schemas']['Chat']

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }
  let response: Response
  try { response = await fetch('/api/' + path, { ...options, signal: AbortSignal.timeout(12000) }) }
  catch { throw new Error('Сервер временно недоступен') }
  let data
  try { data = await response.json() } catch { throw new Error('Сервер временно недоступен') }
  if (!response.ok) throw new ApiError(response.status, data.error ?? 'Ошибка запроса')
  return data
}
