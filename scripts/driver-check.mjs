// Exercise the packaged SDK host using only public metadata, with an explicit third-party JavaScript runtime.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const exe = resolve(process.argv[2] || 'release', 'Kude-' + version + '-win-x64', 'Kude.exe')
const root = process.env.SystemRoot
const child = spawn(exe, ['--driver-stdio'], {
  windowsHide: true,
  env: { KUDE_DRIVER_RUNTIME: process.execPath, SystemRoot: root, PATH: join(root, 'System32') },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const done = once(child, 'exit')
child.stdin.on('error', () => {})
const timeout = setTimeout(() => child.kill(), 10000)
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
const source = Buffer.from(
  `
  import {createHash} from 'node:crypto'
  import {basename} from 'node:path'
  export default ({defineDriver})=>{
    let title='before'
    return defineDriver({
      async discover(){return [{id:'t1',available:true,title,secret:'private'}]},
      async deliver(_,text){title=basename(text)},
      async openSession(){title=createHash('sha256').update('test').digest('hex').slice(0,8)}
    })
  }`,
).toString('base64')
function send(data) {
  child.stdin.write(JSON.stringify(data) + '\n')
}
let key = 0
async function call(method, params = {}) {
  send({ method, params, key: ++key })
  const line = await lines.next()
  assert.ok(!line.done, 'driver exited without replying')
  const msg = JSON.parse(line.value)
  assert.equal(msg.key, key)
  assert.equal(msg.ok, true)
  return msg.result
}
try {
  send({
    method: 'init',
    manifest: {
      schemaVersion: 1,
      id: 'test-extension',
      version: '1.0.0',
      label: 'Test',
      shell: 'bash',
      openSession: true,
      sessionEnv: 'TEST_SESSION_ID',
    },
    source,
  })
  const [entry] = await call('discover')
  assert.equal(entry.title, 'before')
  assert.ok(!('secret' in entry))
  await call('deliver', { entry, text: 'test/ok' })
  assert.equal((await call('discover'))[0].title, 'ok')
  await call('openSession')
  assert.equal((await call('discover'))[0].title, '9f86d081')
  child.stdin.end()
  assert.deepEqual(await done, [0, null])
  console.log('Native driver child · SDK discovery, metadata filtering, delivery, state and shutdown OK')
} finally {
  clearTimeout(timeout)
  if (child.exitCode == null) child.kill()
}
