import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { legacyRuntime } from './legacy-vault.mjs'
import { newer } from '../desktop/handoff.mjs'
async function main() {
  const home = process.env.TANDEM_HOME,
    version = process.argv[2]
  if (!home || !isAbsolute(home)) return 3
  let owner
  const current = async () => JSON.parse(await readFile(join(home, 'desktop-owner.json'), 'utf8'))
  try {
    owner = await current()
    if (
      owner.protocol !== 1 ||
      owner.version !== '0.65.0' ||
      !newer(version, owner.version) ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid < 1 ||
      !/^[a-f0-9-]{36}$/.test(owner.nonce)
    )
      return 3
    process.kill(owner.pid, 0)
  } catch {
    return 3
  }
  try {
    return await legacyRuntime(
      home,
      'handoff',
      async (_socket, exited) => {
        const code = await exited
        if (code !== 0) return code === 2 || code === 3 ? code : 1
        try {
          process.kill(owner.pid, 0)
          return 2
        } catch (e) {
          return e.code === 'ESRCH' ? 0 : 2
        }
      },
      version,
      owner.nonce,
    )
  } catch {
    return 4
  }
}
process.exitCode = await main()
