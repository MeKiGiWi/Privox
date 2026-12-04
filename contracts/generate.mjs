import { mkdir, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { compile } from 'json-schema-to-typescript'
import { fileURLToPath } from 'node:url'
import RefParser from '@apidevtools/json-schema-ref-parser'

const schemaRoot = new URL('../backend/internal/contract/schema/@typespec/json-schema/', import.meta.url)
const output = new URL('../frontend/src/generated/wire.ts', import.meta.url)
function withoutIds(value) {
  if (Array.isArray(value)) value.forEach(withoutIds)
  else if (value && typeof value === 'object') {
    delete value.$id
    Object.values(value).forEach(withoutIds)
  }
  return value
}

const sources = await Promise.all(['ClientEvent', 'ServerEvent'].map(async name => {
  const path = new URL(`${name}.json`, schemaRoot)
  const schema = await RefParser.bundle(fileURLToPath(path))
  return compile(schema, name, { bannerComment: '', additionalProperties: false, unreachableDefinitions: true })
}))
await mkdir(new URL('.', output), { recursive: true })
await writeFile(output, sources.join('\n').replaceAll(/\b([A-Za-z]+)Json\b/g, '$1') + '\nexport type Wire = ClientEvent\nexport type ServerWire = ServerEvent\n')
for (const name of ['ClientEvent', 'ServerEvent']) {
  const schema = withoutIds(await RefParser.dereference(fileURLToPath(new URL(`${name}.json`, schemaRoot))))
  await writeFile(new URL(`${name}.json`, output), JSON.stringify(schema, null, 2))
  await writeFile(new URL(`../backend/internal/contract/${name}.json`, import.meta.url), JSON.stringify(schema, null, 2))
}
execFileSync('npx', ['openapi-typescript', fileURLToPath(new URL('../backend/internal/contract/openapi.yaml', import.meta.url)), '-o', fileURLToPath(new URL('http.ts', output))], { stdio: 'inherit' })
