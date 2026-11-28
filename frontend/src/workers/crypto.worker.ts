import { generateKeyPair, sharedSecret, directionKey } from '../crypto/dh'
import { seal, open, type Binding } from '../crypto/envelope'
import { pack, unpack, type Content } from '../crypto/payload'
import { blockSize } from '../crypto/modes'
import { partition } from './partition'
import type { BlockJob } from './block.worker'

export type Job =
  | { type: 'generate' }
  | { type: 'derive'; secret: bigint; publicKey: string; chat: string; epoch: string; own: number; other: number }
  | { type: 'encrypt'; base: Uint8Array<ArrayBuffer>; binding: Binding; content: Content }
  | { type: 'decrypt'; base: Uint8Array<ArrayBuffer>; binding: Binding; packet: Uint8Array<ArrayBuffer> }

async function blocks(binding: Binding, key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>,
    iv: Uint8Array<ArrayBuffer>, decrypt: boolean) {
  const size = blockSize(binding.algorithm)
  const parts = partition(data.length, size, binding.mode, decrypt, Math.min(3, navigator.hardwareConcurrency || 2))
  const advances = parts.map(() => 0)
  const result = new Uint8Array(data.length)
  const workers: Worker[] = []
  try {
    await Promise.all(parts.map(({ offset, start, end }, i) => new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL('./block.worker.ts', import.meta.url), { type: 'module' })
      workers.push(worker)
      worker.onmessage = ({ data: msg }) => {
        if (msg.error) reject(new Error(msg.error))
        if (typeof msg.blocks === 'number') {
          advances[i] = msg.blocks
          self.postMessage({ progress: data.length ? advances.reduce((a, b) => a + b, 0) * size / data.length : 1 })
        }
        if (msg.output) { result.set(msg.output, start); resolve() }
      }
      worker.onerror = () => reject(new Error('Ошибка обработчика блоков'))
      const slice = data.slice(start, end)
      const previous = start > 0 && decrypt && (binding.mode === 'CBC' || binding.mode === 'CFB')
        ? data.slice(start - size, start) : undefined
      const job: BlockJob = { ...binding, key, data: slice, iv, decrypt, offset, previous }
      worker.postMessage(job, [slice.buffer])
    })))
    return result
  } finally {
    workers.forEach(worker => worker.terminate())
  }
}

async function run(job: Job) {
  if (job.type === 'generate') return generateKeyPair()
  if (job.type === 'derive') {
    const secret = sharedSecret(job.secret, job.publicKey)
    const [send, receive] = await Promise.all([
      directionKey(secret, job.chat, job.epoch, job.own, job.other),
      directionKey(secret, job.chat, job.epoch, job.other, job.own),
    ])
    return { send, receive }
  }
  const { base, binding } = job
  const transform = (key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>, iv: Uint8Array<ArrayBuffer>, decrypt: boolean) =>
    blocks(binding, key, data, iv, decrypt)
  if (job.type === 'encrypt') return seal(base, binding, pack(job.content), transform)
  return unpack(await open(base, binding, job.packet, transform))
}

self.onmessage = async ({ data }: MessageEvent<Job>) => {
  try {
    const result = await run(data)
    const bytes = result instanceof Uint8Array ? result : 'bytes' in result ? result.bytes : undefined
    self.postMessage({ result }, { transfer: bytes ? [bytes.buffer] : [] })
  } catch (e) {
    self.postMessage({ error: (e as Error).message })
  }
}
