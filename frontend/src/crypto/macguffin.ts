import { view, type BlockCipher } from './block'
// Reduced DES S-boxes, in the input order of the MacGuffin paper.
const boxes = [
  "20033110023033211220022313310112",
  "03122220300301313123311212201003",
  "31132021033012023210013220031321",
  "03221231210330101320210230110233",
  "23013023011030121032211232030321",
  "31020330203312013013022113212012",
  "13322311000330211001201231220233",
  "21033000223113323310112312012002",
  "02230012102133012110133231032230",
  "03021231213210233033201302100121",
  "22132030310203210031130220131132",
  "30213012032123121302012110303203",
  "03300321300321321221311210230210",
  "10033332211012212331002302103102",
  "31032302023131102231102310022310",
  "10310211302222030302233031111023",
].map((line, i, lines) => line + (lines[i + 1] ?? '')).filter((_, i) => i % 2 === 0)

const inputs = [
  [2,5,6,9,11,13], [1,4,7,10,8,14], [3,6,8,13,0,15], [12,14,1,2,4,10],
  [0,10,3,14,6,12], [7,8,12,15,1,5], [9,15,5,11,2,7], [11,13,0,4,3,9],
]
let lookup: Uint16Array | undefined
function buildTable() {
  const table = new Uint16Array(65536)
  for (let word = 0; word < table.length; word++) {
    for (let box = 0; box < 8; box++) {
      let index = 0
      for (let bit = 0; bit < 6; bit++) index |= ((word >>> inputs[box][bit]) & 1) << bit
      table[word] |= Number(boxes[box][index]) << (2 * box)
    }
  }
  return table
}

function mix(table: Uint16Array, a: number, b: number, c: number) {
  return (table[(a & 0x0036) | (b & 0x06c0) | (c & 0x6900)] & 0x000f) |
    (table[(a & 0x5048) | (b & 0x2106) | (c & 0x8411)] & 0x00f0) |
    (table[(a & 0x8601) | (b & 0x4828) | (c & 0x10c4)] & 0x3300) |
    (table[(a & 0x2980) | (b & 0x9011) | (c & 0x022a)] & 0xcc00)
}

export class MacGuffin implements BlockCipher {
  readonly blockSize = 8
  private readonly keys = new Uint16Array(96)
  private readonly table: Uint16Array

  constructor(key: Uint8Array) {
    view(key, 16)
    this.table = lookup ??= buildTable()
    for (let half = 0; half < 2; half++) {
      let block = key.slice(half * 8, half * 8 + 8)
      for (let round = 0; round < 32; round++) {
        block = this.encryptBlock(block)
        const data = view(block, 8)
        for (let i = 0; i < 3; i++) this.keys[round * 3 + i] ^= data.getUint16(i * 2, true)
      }
    }
  }

  private transform(block: Uint8Array, decrypt: boolean) {
    const data = view(block, 8)
    const words = [data.getUint16(0, true), data.getUint16(2, true), data.getUint16(4, true), data.getUint16(6, true)]
    for (let i = 0; i < 32; i++) {
      const round = decrypt ? 31 - i : i
      const j = round & 3, k = round * 3
      words[j] ^= mix(this.table, words[(j + 1) & 3] ^ this.keys[k], words[(j + 2) & 3] ^ this.keys[k + 1], words[(j + 3) & 3] ^ this.keys[k + 2])
    }
    const out = new Uint8Array(8)
    const result = new DataView(out.buffer)
    words.forEach((word, i) => result.setUint16(i * 2, word, true))
    return out
  }

  encryptBlock(block: Uint8Array) { return this.transform(block, false) }
  decryptBlock(block: Uint8Array) { return this.transform(block, true) }
}
