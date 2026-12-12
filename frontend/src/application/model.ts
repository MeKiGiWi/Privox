export interface Message {
  id: string
  chat: string
  from: number
  time: number
  kind: 'text' | 'file'
  name: string
  mime: string
  text?: string
  file?: Blob
  fileBytes?: Uint8Array<ArrayBuffer>
  pending?: 1
  attemptedEpoch?: string
  sendError?: string
  stored?: true
}
