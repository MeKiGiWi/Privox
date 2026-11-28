import type { Job } from './crypto.worker'

export function runCrypto<T>(job: Job, signal: AbortSignal, progress?: (value: number) => void, transfer: Transferable[] = []) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const worker = new Worker(new URL('./crypto.worker.ts', import.meta.url), { type: 'module' })
    const close = () => {
      worker.terminate()
      signal.removeEventListener('abort', abort)
    }
    const abort = () => { close(); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    worker.onmessage = ({ data }) => {
      if (data.progress !== undefined) { progress?.(data.progress); return }
      close()
      if (data.error) reject(new Error(data.error))
      else resolve(data.result)
    }
    worker.onerror = () => { close(); reject(new Error('Ошибка криптографического обработчика')) }
    try { worker.postMessage(job, transfer) } catch (error) { close(); reject(error) }
  })
}
