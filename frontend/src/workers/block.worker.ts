import { makeCipher, transform, type Options } from '../crypto/modes'

export interface BlockJob extends Options {
  key: Uint8Array<ArrayBuffer>
  data: Uint8Array<ArrayBuffer>
  iv: Uint8Array<ArrayBuffer>
  decrypt: boolean
  offset: number
  previous?: Uint8Array<ArrayBuffer>
}

self.onmessage = ({ data }: MessageEvent<BlockJob>) => {
  try {
    const cipher = makeCipher(data.algorithm, data.key)
    const output = transform(cipher, data.mode, data.decrypt, data.data, data.iv, {
      offset: data.offset,
      previous: data.previous,
      progress: blocks => self.postMessage({ blocks }),
    })
    self.postMessage({ output }, { transfer: [output.buffer] })
  } catch (e) {
    self.postMessage({ error: (e as Error).message })
  }
}
