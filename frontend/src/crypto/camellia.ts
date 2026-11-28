import { view, type BlockCipher } from './block'
const s1 = [
  112, 130, 44, 236, 179, 39, 192, 229, 228, 133, 87, 53, 234, 12, 174, 65,
  35, 239, 107, 147, 69, 25, 165, 33, 237, 14, 79, 78, 29, 101, 146, 189,
  134, 184, 175, 143, 124, 235, 31, 206, 62, 48, 220, 95, 94, 197, 11, 26,
  166, 225, 57, 202, 213, 71, 93, 61, 217, 1, 90, 214, 81, 86, 108, 77,
  139, 13, 154, 102, 251, 204, 176, 45, 116, 18, 43, 32, 240, 177, 132, 153,
  223, 76, 203, 194, 52, 126, 118, 5, 109, 183, 169, 49, 209, 23, 4, 215,
  20, 88, 58, 97, 222, 27, 17, 28, 50, 15, 156, 22, 83, 24, 242, 34,
  254, 68, 207, 178, 195, 181, 122, 145, 36, 8, 232, 168, 96, 252, 105, 80,
  170, 208, 160, 125, 161, 137, 98, 151, 84, 91, 30, 149, 224, 255, 100, 210,
  16, 196, 0, 72, 163, 247, 117, 219, 138, 3, 230, 218, 9, 63, 221, 148,
  135, 92, 131, 2, 205, 74, 144, 51, 115, 103, 246, 243, 157, 127, 191, 226,
  82, 155, 216, 38, 200, 55, 198, 59, 129, 150, 111, 75, 19, 190, 99, 46,
  233, 121, 167, 140, 159, 110, 188, 142, 41, 245, 249, 182, 47, 253, 180, 89,
  120, 152, 6, 106, 231, 70, 113, 186, 212, 37, 171, 66, 136, 162, 141, 250,
  114, 7, 185, 85, 248, 238, 172, 10, 54, 73, 42, 104, 60, 56, 241, 164,
  64, 40, 211, 123, 187, 201, 67, 193, 21, 227, 173, 244, 119, 199, 128, 158,
]
type Word = [number, number]
const rotateByte = (x: number) => ((x << 1) | (x >>> 7)) & 255
const s2 = s1.map(rotateByte)
const s3 = s1.map(x => (x >>> 1) | ((x & 1) << 7))
const s4 = s1.map((_, x) => s1[rotateByte(x)])
const halves = (x: bigint): Word => [Number(x >> 32n) >>> 0, Number(x & 0xffffffffn)]
const join = (x: Word) => (BigInt(x[0] >>> 0) << 32n) | BigInt(x[1] >>> 0)
const xor = (a: Word, b: Word): Word => [a[0] ^ b[0], a[1] ^ b[1]]

function f(input: Word, key: Word): Word {
  const hi = input[0] ^ key[0], lo = input[1] ^ key[1]
  const a = s1[hi >>> 24], b = s2[(hi >>> 16) & 255], c = s3[(hi >>> 8) & 255], d = s4[hi & 255]
  const e = s2[lo >>> 24], g = s3[(lo >>> 16) & 255], h = s4[(lo >>> 8) & 255], j = s1[lo & 255]
  return [
    ((a ^ c ^ d ^ g ^ h ^ j) << 24) | ((a ^ b ^ d ^ e ^ h ^ j) << 16) |
    ((a ^ b ^ c ^ e ^ g ^ j) << 8) | (b ^ c ^ d ^ e ^ g ^ h),
    ((a ^ b ^ g ^ h ^ j) << 24) | ((b ^ c ^ e ^ h ^ j) << 16) |
    ((c ^ d ^ e ^ g ^ j) << 8) | (a ^ d ^ e ^ g ^ h),
  ]
}
function fl([hi, lo]: Word, [kh, kl]: Word, inverse: boolean): Word {
  const rotate = (v: number) => (v << 1) | (v >>> 31)
  if (inverse) hi ^= lo | kl
  lo ^= rotate(hi & kh)
  if (!inverse) hi ^= lo | kl
  return [hi, lo]
}
const sigma = [0xa09e667f3bcc908bn, 0xb67ae8584caa73b2n, 0xc6ef372fe94f82ben, 0x54ff53a5f1d36f1cn].map(halves)
function subkeys(x: bigint, rotation: number): [Word, Word] {
  const n = BigInt(rotation)
  const rotated = BigInt.asUintN(128, (x << n) | (x >> (128n - n)))
  return [halves(rotated >> 64n), halves(BigInt.asUintN(64, rotated))]
}

export class Camellia implements BlockCipher {
  readonly blockSize = 16
  private readonly whitening: Word[]
  private readonly rounds: Word[]
  private readonly layers: Word[]

  constructor(key: Uint8Array) {
    const input = view(key, 16)
    const kl = (input.getBigUint64(0) << 64n) | input.getBigUint64(8)
    const [left, right] = subkeys(kl, 0)
    let a = left, b = xor(right, f(left, sigma[0]))
    a = xor(xor(a, f(b, sigma[1])), left)
    b = xor(b, right)
    b = xor(b, f(a, sigma[2]))
    a = xor(a, f(b, sigma[3]))
    const ka = (join(a) << 64n) | join(b)
    this.whitening = [left, right, ...subkeys(ka, 111)]
    this.layers = [...subkeys(ka, 30), ...subkeys(kl, 77)]
    this.rounds = [
      ...subkeys(ka, 0), ...subkeys(kl, 15), ...subkeys(ka, 15), ...subkeys(kl, 45),
      subkeys(ka, 45)[0], subkeys(kl, 60)[1], ...subkeys(ka, 60),
      ...subkeys(kl, 94), ...subkeys(ka, 94), ...subkeys(kl, 111),
    ]
  }

  private transform(block: Uint8Array, decrypt: boolean) {
    const data = view(block, 16)
    const w = this.whitening
    const l = this.layers
    let a = xor([data.getUint32(0), data.getUint32(4)], w[decrypt ? 2 : 0])
    let b = xor([data.getUint32(8), data.getUint32(12)], w[decrypt ? 3 : 1])
    for (let i = 0; i < 18; i++) {
      if (i === 6 || i === 12) {
        const j = i === 6 ? 0 : 2
        a = fl(a, l[decrypt ? 3 - j : j], false)
        b = fl(b, l[decrypt ? 2 - j : j + 1], true)
      }
      const k = this.rounds[decrypt ? 17 - i : i]
      if (i % 2 === 0) b = xor(b, f(a, k))
      else a = xor(a, f(b, k))
    }
    const first = xor(b, w[decrypt ? 0 : 2]), second = xor(a, w[decrypt ? 1 : 3])
    const out = new Uint8Array(16)
    const target = new DataView(out.buffer)
    target.setUint32(0, first[0]); target.setUint32(4, first[1])
    target.setUint32(8, second[0]); target.setUint32(12, second[1])
    return out
  }

  encryptBlock(block: Uint8Array) { return this.transform(block, false) }
  decryptBlock(block: Uint8Array) { return this.transform(block, true) }
}
