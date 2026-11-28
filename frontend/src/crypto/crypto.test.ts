import { describe, expect, it } from 'vitest'
import { hex, fromHex } from './bytes'
import { Camellia } from './camellia'
import { MacGuffin } from './macguffin'
import { directionKey, generateKeyPair, modPow, prime, sharedSecret } from './dh'
import { seal, open, type Binding } from './envelope'
import { algorithms, blockSize, independent, makeCipher, modes, newIV, pad, paddings, transform, unpad } from './modes'
import { partition } from '../workers/partition'

const k = '0123456789abcdeffedcba9876543210'
const key = fromHex(k)
it('Camellia-128 RFC 3713 Appendix A', () => {
  const cipher = new Camellia(key)
  const expected = fromHex('67673138549669730857065648eabe43')
  expect(cipher.encryptBlock(key)).toEqual(expected)
  expect(cipher.decryptBlock(expected)).toEqual(key)
})

it.each([
  ['00000000000000000000000000000000', '0000000000000000', 'a560ae037fdc2db4'],
  ['000102030405060708090a0b0c0d0e0f', '0000000000000000', 'c276abc201a557d2'],
  ['000102030405060708090a0b0c0d0e0f', '0001020304050607', 'ddd524724dab18e8'],
  [k, 'ffffffffffffffff', '3bdfbd66105c3664'],
])('MacGuffin FSE reference %s / %s', (key, plain, encrypted) => {
  const cipher = new MacGuffin(fromHex(key))
  expect(hex(cipher.encryptBlock(fromHex(plain)))).toBe(encrypted)
  expect(hex(cipher.decryptBlock(fromHex(encrypted)))).toBe(plain)
})

describe('Modes and padding', () => {
  for (const algorithm of algorithms) for (const mode of modes) for (const padding of paddings) {
    it(`${algorithm}/${mode}/${padding}`, () => {
      const cipher = makeCipher(algorithm, key)
      const size = cipher.blockSize
      const iv = newIV(mode, size)
      for (const data of [new Uint8Array(), new Uint8Array(size), fromHex('ff00ab4500000000ffae0000')]) {
        const ciphertext = transform(cipher, mode, false, pad(data, size, padding), iv)
        expect(unpad(transform(cipher, mode, true, ciphertext, iv), size, padding, data.length)).toEqual(data)
      }
    })
  }

  it.each([
    ['Camellia', 'CBC', false], ['Camellia', 'CBC', true], ['MacGuffin', 'CFB', true],
    ['Camellia', 'ECB', false], ['MacGuffin', 'CTR', false], ['Camellia', 'RandomDelta', true],
  ] as const)('workspace segments match sequential %s %s %s', (algorithm, mode, decrypt) => {
    const cipher = makeCipher(algorithm, key)
    const size = cipher.blockSize
    const data = Uint8Array.from({ length: size * 9001 }, (_, i) => (i ^ (i >> 8)) & 255)
    const iv = newIV(mode, size)
    const parts = partition(data.length, size, mode, decrypt, 3)
    expect(parts.length).toBe(independent(mode, decrypt) ? 3 : 1)
    const result = new Uint8Array(data.length)
    for (const { start, end, offset } of parts) {
      const previous = start && (mode === 'CBC' || mode === 'CFB') ? data.slice(start - size, start) : undefined
      result.set(transform(cipher, mode, decrypt, data.slice(start, end), iv, { offset, previous }), start)
    }
    expect(hex(result)).toBe(hex(transform(cipher, mode, decrypt, data, iv)))
  })

  it('rejects invalid padding', () => {
    expect(() => unpad(fromHex('0000000000010403'), 8, 'PKCS7', 5)).toThrow()
    expect(() => unpad(fromHex('0000000000010003'), 8, 'ANSI-X923', 5)).toThrow()
    expect(() => unpad(fromHex('0000000000000000'), 8, 'ISO10126', 5)).toThrow()
    expect(() => unpad(fromHex('0000000000000001'), 8, 'Zeros', 7)).toThrow()
  })
})

it('FFDHE public key validation and directional HKDF agreement', async () => {
  const a = generateKeyPair(), b = generateKeyPair()
  const left = sharedSecret(a.secret, b.publicKey), right = sharedSecret(b.secret, a.publicKey)
  const epoch = '77'.repeat(24)
  const send = await directionKey(left, 'chat', epoch, 1, 2)
  expect(send).toEqual(await directionKey(right, 'chat', epoch, 1, 2))
  expect(send).not.toEqual(await directionKey(right, 'chat', epoch, 2, 1))
  expect(() => sharedSecret(a.secret, '00'.repeat(256))).toThrow()
  expect(() => sharedSecret(a.secret, (prime - 2n).toString(16))).toThrow()
  expect(modPow(4n, 13n, 497n)).toBe(445n)
})

it.each(algorithms)('%s verifies tag and binding before decrypt', async algorithm => {
  const b: Binding = { algorithm, mode: 'CTR', padding: 'Zeros', id: '11'.repeat(16), epoch: '12'.repeat(24), chat: 'a', from: 1 }
  const payload = fromHex('0001020000')
  let transforms = 0
  const process = async (key: Uint8Array, data: Uint8Array, iv: Uint8Array, decrypt: boolean) => {
    transforms++
    expect(iv.length).toBe(blockSize(algorithm))
    return transform(makeCipher(algorithm, key), b.mode, decrypt, data, iv)
  }
  const ciphertext = await seal(key, b, payload, process)
  expect(await open(key, b, ciphertext, process)).toEqual(payload)
  await expect(open(key, { ...b, from: 2 }, ciphertext, process)).rejects.toThrow('целостности')
  ciphertext[ciphertext.length - 1] ^= 1
  await expect(open(key, b, ciphertext, process)).rejects.toThrow('целостности')
  expect(transforms).toBe(2)
})

it.each([
  ['CBC', 'c835167a188404db3c4eaa4153a7659adb07f07f82eb5a091d35388554d78632'],
  ['CFB', '8c3d0911d08eae60dc0bc7d844cbbc22c48ecf4d1b25c07b8e5964319ac725ad'],
  ['OFB', '8c3d0911d08eae60dc0bc7d844cbbc22eda77044587d43e7884dd9bb46635126'],
] as const)('Camellia %s matches LibreSSL wire bytes', (mode, expected) => {
  const plaintext = fromHex('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f')
  const iv = fromHex('f0f1f2f3f4f5f6f7f8f9fafb00000000')
  const cipher = new Camellia(key)
  expect(hex(transform(cipher, mode, false, plaintext, iv))).toBe(expected)
  expect(transform(cipher, mode, true, fromHex(expected), iv)).toEqual(plaintext)
})

it('Random Delta wraps only the start word and preserves the odd step', () => {
  const identity = { blockSize: 8, encryptBlock: (p: Uint8Array) => p.slice(), decryptBlock: (p: Uint8Array) => p.slice() }
  const iv = fromHex('fffffffe00000003')
  expect(hex(transform(identity, 'RandomDelta', false, new Uint8Array(24), iv))).toBe(
    'fffffffe0000000300000001000000030000000400000003',
  )
  expect(() => transform(identity, 'RandomDelta', false, new Uint8Array(8), fromHex('0000000000000002'))).toThrow()
})
