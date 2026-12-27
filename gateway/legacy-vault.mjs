// Only the original application runtime can read its own safeStorage records.
// The staged helper has a fixed entry point and never loads an old project's code.
import { copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

const binaries = {
  'AgentWorkspace.exe': '6c5e608d5ad6aabc47d95d1ff1769187f511c8d25a3c825ea8c06f47a2063391',
  'chrome_100_percent.pak': 'd3bd0c80348ef27db06e1166f3bc2da9a3ceb18eb43ec1ea4a23bfc0fc613ab5',
  'chrome_200_percent.pak': '0627475518ecb15650c05a0c438ce27e84568739657f76ad6faf867b5d95ac4f',
  'd3dcompiler_47.dll': 'f5c95e919b4ffa1ac71049cd45b9f986d2965e6888395ca2806337985334fa56',
  'dxcompiler.dll': 'c1a1c8f26b93f7ad453c7b3ffbdf9ebb48c6f695f0665095f41eb502eaa7147e',
  'electron_wer.dll': 'e84eb98156b3c52972b21ff58591a7aaa853dfcdf492567ea05d8bcf2933196d',
  'ffmpeg.dll': '267cb4e0f138e1461555f44030ee9a175fde05638ed9e106ca912bc3e4de4ad1',
  'icudtl.dat': 'e1ed8f674bb8449731b79cae956042da59f9ecbd37c8d3f86586a22b4836e5b2',
  'resources.pak': '0385e425dff4beb67ed7c3c17e0b99eaced230bb898365c87be101b8944ee0b7',
  'snapshot_blob.bin': 'e92d25d1ff579dd43864d3f949dba86378c0bf242b296d91a964698bbb5ebf09',
  'v8_context_snapshot.bin': 'cf7d5ce2552bc4f0541bb5fba70a2ee0eb59c8b8207a0b3cc3d713767cbebd66',
  'vk_swiftshader.dll': 'e20febf70716a65e50a1f184ba07e5ed6a350f1a17ee3cb6cc514cdfda40797e',
  'vulkan-1.dll': 'cb3f6461d0e749908ceb031a2424ea84b644e1361a647b5ff88e3b97170cf873',
  'locales/en-US.pak': 'de43db43fe0072543ab225f6d762cce3656a1639bf9e25f371fe0e80d9eabba7',
  'locales/zh-CN.pak': 'fe9644a1142b457ab63322f08dbd849ee9e05cad7bd49f64296204e6ce2fdefd',
}
const unsupported = () =>
  Object.assign(
    Error(
      '需要使用原 Windows 账号和兼容的 0.65.0 运行时迁移本机凭据。便携版请将 TANDEM_LEGACY_APP 指向 0.65.0 的解压目录。原凭据已保留。',
    ),
    { code: 'LEGACY_UNAVAILABLE' },
  )

// The old desktop used a separate profile whenever TANDEM_HOME was explicitly
// set, even if its value happened to be the usual default directory. Rust
// knows whether it was set before passing an absolute path to the gateway.
export function legacyProfile(home, selected = process.env.TANDEM_LEGACY_PROFILE) {
  const isolated = resolve(home, 'electron')
  const equal = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase()
  if (selected && isAbsolute(selected) && equal(selected, isolated)) return isolated
  if (!equal(home, join(homedir(), '.tandem'))) return isolated
  const standard = join(process.env.APPDATA || '', 'tandem-agent-workspace')
  if (!isAbsolute(standard) || (selected && (!isAbsolute(selected) || !equal(selected, standard))))
    throw unsupported()
  return standard
}

export async function legacyRuntime(home, purpose, run, version = '', ownerNonce = '') {
  if (process.platform !== 'win32' || !isAbsolute(home)) throw unsupported()
  const source =
    process.env.TANDEM_LEGACY_APP ||
    join(process.env.LOCALAPPDATA || '', 'Programs', 'AgentWorkspace', '0.65.0')
  if (!isAbsolute(source)) throw unsupported()
  const root = await mkdtemp(join(tmpdir(), 'workspace-migration-'))
  const app = join(root, 'resources', 'app')
  try {
    await mkdir(app, { recursive: true })
    await mkdir(join(root, 'locales'))
    for (const [file, digest] of Object.entries(binaries)) {
      const destination = join(root, file)
      if (!(await lstat(join(source, file))).isFile()) throw unsupported()
      await copyFile(join(source, file), destination)
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(destination)) hash.update(chunk)
      if (hash.digest('hex') !== digest) throw unsupported()
    }
    if (purpose === 'handoff') {
      await copyFile(new URL('../desktop/handoff.mjs', import.meta.url), join(app, 'handoff.mjs'))
      // ESM top-level await keeps Chromium from initializing a second profile
      // while waiting for the primary to finish saving its own Local State.
      await writeFile(
        join(app, 'handoff-main.mjs'),
        `
        import {app} from 'electron'
        import {readFileSync} from 'node:fs'
        import {join} from 'node:path'
        import {acquireDesktop} from './handoff.mjs'
        app.setName('协作工作台')
        app.setPath('userData',process.env.WORKSPACE_USER_DATA)
        let owner
        try{owner=JSON.parse(readFileSync(join(process.env.TANDEM_HOME,'desktop-owner.json'),'utf8'))}catch{}
        if(!owner||owner.protocol!==1||owner.version!=='0.65.0'||owner.nonce!==process.env.WORKSPACE_OWNER_NONCE)app.exit(3)
        const ok=await acquireDesktop(app,process.env.TANDEM_HOME,process.env.WORKSPACE_TARGET)
        if(ok)app.releaseSingleInstanceLock()
        app.exit(ok?0:2)
      `,
      )
    } else await copyFile(new URL('./legacy-vault.cjs', import.meta.url), join(app, 'legacy-vault.cjs'))
    await writeFile(
      join(app, 'package.json'),
      JSON.stringify({
        name: 'agent-workspace',
        version: '0.65.0',
        type: 'module',
        main: purpose === 'handoff' ? 'handoff-main.mjs' : 'legacy-vault.cjs',
      }),
    )
    const userData = legacyProfile(home)
    if (purpose === 'migrate' && !(await lstat(join(userData, 'Local State'))).isFile()) throw unsupported()
    const exe = join(root, 'AgentWorkspace.exe')
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(SYSTEMROOT|WINDIR|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|PROGRAMDATA|PROGRAMFILES(?:\(X86\))?|COMSPEC)$/i.test(
          key,
        ),
      ),
    )
    const channel = '\\\\.\\pipe\\agent-workspace-' + randomUUID()
    const token = randomBytes(32).toString('base64url')
    const server = createServer()
    if (purpose === 'migrate') {
      server.listen(channel)
      await once(server, 'listening')
    }
    const child = spawn(exe, [], {
      cwd: root,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...env,
        TANDEM_HOME: home,
        WORKSPACE_USER_DATA: userData,
        WORKSPACE_OPERATION: purpose,
        WORKSPACE_TARGET: version,
        WORKSPACE_OWNER_NONCE: ownerNonce,
        WORKSPACE_MIGRATION_PIPE: channel,
        WORKSPACE_MIGRATION_AUTH: token,
      },
    })
    const exited = once(child, 'exit')
      .then(([code]) => code)
      .catch(() => 1)
    const timeout = setTimeout(
      () => {
        if (child.exitCode === null) child.kill()
      },
      purpose === 'handoff' ? 350000 : 30000,
    )
    let socket
    try {
      if (purpose === 'migrate') {
        const connected = await Promise.race([once(server, 'connection'), exited.then(() => null)])
        if (!connected) throw Error('LEGACY_CONNECT')
        socket = connected[0]
        socket.on('error', () => socket.destroy())
        socket.setTimeout(12000, () => socket.destroy())
        server.close()
      }
      return await run(socket, exited, token)
    } finally {
      if (server.listening) server.close()
      socket?.destroy()
      await exited
      clearTimeout(timeout)
    }
  } catch {
    throw unsupported()
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 250 }).catch(() => {})
  }
}

// Gather only the known credential columns. No app profile, history, prompt or
// arbitrary file can be selected by a web client. Nothing is rewritten until
// the whole conversion round trip has succeeded for every row.
export async function migrateLegacy(store, dir, vault) {
  const changes = [],
    values = new Map()
  function collect(row, key) {
    const value = row[key]
    if (
      !value ||
      value.dpapi != null ||
      (typeof value.sealed === 'string' && value.sealed.startsWith('dpapi:'))
    )
      return
    const sealed = typeof value === 'string' ? null : value.sealed
    if (
      sealed !== null &&
      (typeof sealed !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(sealed) || sealed.length > 8192)
    )
      throw unsupported()
    const index = sealed === null ? 'plain:' + value : 'legacy:' + sealed
    if (!values.has(index)) values.set(index, { sealed, plain: sealed === null ? value : null, slots: [] })
    values.get(index).slots.push({ row, key })
  }
  for (const table of ['projects', 'pending_hosts', 'pending_enrollments']) {
    const column = table === 'projects' ? 'data' : 'credential'
    for (const item of store.db.prepare('SELECT rowid, ' + column + ' AS json FROM ' + table).all()) {
      const decoded = JSON.parse(item.json)
      if (table === 'projects') {
        if (decoded.credentials) collect(decoded.credentials, 'token')
        for (const agent of decoded.agents) collect(agent, 'key')
      } else {
        item.credential = decoded
        collect(item, 'credential')
      }
      changes.push({ table, column, item, decoded })
    }
  }
  if (!values.size) return
  const sealed = [...values.values()].filter((v) => v.sealed)
  if (sealed.length) {
    await legacyRuntime(dir, 'migrate', async (socket, exited, token) => {
      const lines = createInterface({ input: socket, crlfDelay: Infinity })
      let verified = false
      let index = 0
      for await (const line of lines) {
        if (!verified) {
          if (line !== token) throw unsupported()
          verified = true
          socket.write(JSON.stringify(sealed.map((v) => v.sealed)) + '\n')
          continue
        }
        if (!line.startsWith('credential:')) throw unsupported()
        const value = line.slice(11)
        if (!/^[\w-]{43}$/.test(value) || index >= sealed.length) throw unsupported()
        sealed[index++].plain = value
      }
      const status = await exited
      if (status !== 0 || index !== sealed.length) throw unsupported()
    })
  }
  // Keep the old sealed value beside the verified DPAPI value so existing
  // project identities can still be opened in the original application.
  for (const item of values.values()) {
    const secured = await vault.seal(item.plain)
    if ((await vault.open(secured)) !== item.plain) throw unsupported()
    for (const { row, key } of item.slots)
      row[key] = item.sealed ? { sealed: item.sealed, dpapi: secured } : { sealed: secured }
  }
  store.tx(() => {
    for (const { table, column, item, decoded } of changes) {
      const encoded = JSON.stringify(table === 'projects' ? decoded : item.credential)
      if (encoded === item.json) continue
      const updated = store.db
        .prepare('UPDATE ' + table + ' SET ' + column + '=? WHERE rowid=? AND ' + column + '=?')
        .run(encoded, item.rowid, item.json)
      if (updated.changes !== 1) throw unsupported()
    }
  })
}
