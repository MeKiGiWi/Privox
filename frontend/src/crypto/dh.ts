import { encode, fromHex, hex, random } from './bytes'

// RFC 7919, Appendix A.1 (ffdhe2048).
export const prime = BigInt('0x' +
  'FFFFFFFFFFFFFFFFADF85458A2BB4A9AAFDC5620273D3CF1' +
  'D8B9C583CE2D3695A9E13641146433FBCC939DCE249B3EF9' +
  '7D2FE363630C75D8F681B202AEC4617AD3DF1ED5D5FD6561' +
  '2433F51F5F066ED0856365553DED1AF3B557135E7F57C935' +
  '984F0C70E0E68B77E2A689DAF3EFE8721DF158A136ADE735' +
  '30ACCA4F483A797ABC0AB182B324FB61D108A94BB2C8E3FB' +
  'B96ADAB760D7F4681D4F42A3DE394DF4AE56EDE76372BB19' +
  '0B07A7C8EE0A6D709E02FCE1CDF7E2ECC03404CD28342F61' +
  '9172FE9CE98583FF8E4F1232EEF28183C3FE3B1B4C6FAD73' +
  '3BB5FCBC2EC22005C58EF1837D1683B2C6F34A26C1B2EFFA' +
  '886B423861285C97FFFFFFFFFFFFFFFF')
const order = (prime - 1n) / 2n

export function modPow(base: bigint, exponent: bigint, modulus: bigint) {
  let result = 1n
  base %= modulus
  while (exponent > 0n) {
    if (exponent & 1n) result = result * base % modulus
    base = base * base % modulus
    exponent >>= 1n
  }
  return result
}

export function generateKeyPair() {
  // Uniformly sample a 256-bit exponent with the top bit set.
  const bytes = random(32)
  bytes[0] |= 128
  const secret = BigInt('0x' + hex(bytes))
  return { secret, publicKey: modPow(2n, secret, prime).toString(16).padStart(512, '0') }
}

export function sharedSecret(secret: bigint, publicKey: string) {
  if (!/^[0-9a-f]{512}$/i.test(publicKey)) throw new Error('Некорректный открытый ключ DH')
  const y = BigInt('0x' + publicKey)
  if (y < 2n || y > prime - 2n || modPow(y, order, prime) !== 1n) throw new Error('Открытый ключ вне подгруппы DH')
  const shared = modPow(y, secret, prime)
  return fromHex(shared.toString(16).padStart(512, '0'))
}

export async function hkdf(secret: Uint8Array<ArrayBuffer>, salt: Uint8Array<ArrayBuffer>, info: string, length: number) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: encode(info) }, key, length * 8))
}

export function directionKey(secret: Uint8Array<ArrayBuffer>, chat: string, epoch: string, from: number, to: number) {
  return hkdf(secret, fromHex(epoch), JSON.stringify(['direction-v1', chat, from, to]), 32)
}
