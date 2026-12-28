import { brandPlugin } from './plugin-brand.mjs'
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
const root = fileURLToPath(new URL('../', import.meta.url))
const out = process.argv[2] || join(root, 'artifacts', 'kude-deepseek-harness')
const plugin = join(root, 'plugins', 'agents', 'deepseek-harness')
await mkdir(join(out, 'sdk'), { recursive: true })
for (const file of ['package.json', 'cordis.patch.yml']) await copyFile(join(plugin, file), join(out, file))
for (const file of ['host.mjs', 'client.mjs']) await copyFile(join(root, 'sdk', file), join(out, 'sdk', file))
const entry = await readFile(join(plugin, 'index.mjs'), 'utf8')
await writeFile(join(out, 'index.mjs'), entry.replaceAll('../../../sdk/', './sdk/'))
await brandPlugin(root, 'deepseek-harness', out, './icon.svg')
console.log(out)
