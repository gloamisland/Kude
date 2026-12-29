import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const hosts = ['codex', 'claude', 'deepseek-harness']
const options = { windowsHide: true, encoding: 'utf8' }

export async function stageExtensions(dir, nativeHost, selected = hosts) {
  for (const host of selected) {
    if (!hosts.includes(host)) throw Error('Unknown host')
    const script = host === 'deepseek-harness' ? 'harness' : host
    execFileSync(
      process.execPath,
      [
        join(root, 'scripts', 'package-' + script + '.mjs'),
        join(dir, host),
        ...(nativeHost && script !== 'harness' ? [nativeHost] : []),
      ],
      options,
    )
  }
}
