import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { once } from 'node:events'
import { stageExtensions } from './stage-extensions.mjs'
await stageExtensions(resolve('artifacts/dev-extensions'), resolve('src-tauri/target/release/kude-host.exe'))
const child = spawn(resolve('src-tauri/target/release/kude.exe'), process.argv.slice(2), {
  stdio: 'inherit',
  env: { ...process.env, WORKSPACE_DEV: '1', WORKSPACE_DEV_NODE: process.execPath },
})
const [code] = await once(child, 'exit')
process.exitCode = code ?? 1
