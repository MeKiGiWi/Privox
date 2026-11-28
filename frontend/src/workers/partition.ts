import { independent, type Mode } from '../crypto/modes'

export function partition(length: number, size: number, mode: Mode, decrypt: boolean, maxWorkers: number) {
  const blocks = length / size
  const count = independent(mode, decrypt) ? Math.max(1, Math.min(maxWorkers, Math.ceil(blocks / 4096))) : 1
  const stride = Math.ceil(blocks / count)
  return Array.from({ length: count }, (_, i) => {
    const offset = i * stride
    return { offset, start: offset * size, end: Math.min(blocks, offset + stride) * size }
  })
}
