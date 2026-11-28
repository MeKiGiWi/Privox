export interface BlockCipher {
  readonly blockSize: number
  encryptBlock(block: Uint8Array): Uint8Array
  decryptBlock(block: Uint8Array): Uint8Array
}

export function view(bytes: Uint8Array, size: number) {
  if (bytes.length !== size) throw new Error(`Ожидалось ${size} байт`)
  return new DataView(bytes.buffer, bytes.byteOffset, size)
}
