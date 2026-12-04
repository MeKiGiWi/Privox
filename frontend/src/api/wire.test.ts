import { describe, expect, it } from 'vitest'
import { serverEvent } from './wire'

describe('server event contract', () => {
  it('accepts a fully specified fragment', () => {
    expect(serverEvent({ type: 'fragment', chat: 'c', epoch: 'e', id: 'i', from: 2, index: 0, count: 1, data: 'YQ==', ack: 'a' }).type).toBe('fragment')
  })

  it('rejects an event with missing variant fields', () => {
    expect(() => serverEvent({ type: 'fragment', chat: 'c' })).toThrow('Некорректное событие сервера')
  })
})
