import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { lifetime, projectName, validateTicket } from '../scripts/lan-guest.mjs'
import { interactiveOptions, openTrial, trialOptions } from '../scripts/lan-trial.mjs'

// Synthetic NIC data for all non-loopback scenarios. No real LAN binds.
const host = '192.168.12.8'
const peer = '192.168.13.42'
const nic = (address, netmask = '255.255.254.0') => ({ ethernet: [{ address, netmask, internal: false }] })
const args = ['--host', host, '--peer', peer]

test('interactive host only suggests matching interfaces and asks for a specific IP when ambiguous', async () => {
  const second = '192.168.13.11'
  const multiple = { ...nic(host), wifi: nic(second).ethernet, vpn: nic('10.12.0.1').ethernet }
  const answers =
    (...lines) =>
    async () =>
      lines.shift()
  assert.deepEqual(await interactiveOptions(answers(peer), nic(host)), { host, peer, port: 4861 })
  assert.deepEqual(await interactiveOptions(answers(peer, second), multiple), {
    host: second,
    peer,
    port: 4861,
  })
  assert.equal(await interactiveOptions(answers(''), multiple), null)
  assert.equal(await interactiveOptions(answers(peer, ''), multiple), null)
  await assert.rejects(interactiveOptions(answers(peer, '10.12.0.1'), multiple))
  await assert.rejects(interactiveOptions(answers(peer + ' & echo'), multiple))
})

test('trial accepts only distinct private unicast addresses on an actual local subnet', () => {
  assert.deepEqual(trialOptions(args, nic(host)), { host, peer, port: 4861 })
  assert.equal(trialOptions([...args, '--port', '65432'], nic(host)).port, 65432)
  for (const ip of [
    '192.168.12.0',
    '192.168.13.255',
    '192.168.14.4',
    '192.168.12.09',
    '192.168.12.9\n',
    '::1',
    '127.0.0.1',
    'localhost',
    '0.0.0.0',
    '8.8.8.8',
    '169.254.1.1',
    '10.0.0.5',
    host,
  ]) {
    assert.throws(() => trialOptions(['--host', host, '--peer', ip], nic(host)))
  }
  for (const [a, b] of [
    ['127.0.0.1', '127.0.0.1'],
    ['172.32.3.5', '172.32.3.7'],
    ['8.8.8.7', '8.8.8.8'],
  ])
    assert.throws(() => trialOptions(['--host', a, '--peer', b], nic(a)))
  for (const invalid of [[], [...args, '--port'], [...args, '--host', peer], [...args, '--all', 'true']])
    assert.throws(() => trialOptions(invalid, nic(host)))
  for (const value of ['0', '65536', '1.5', '+4861', '0123', '4861 --foo'])
    assert.throws(() => trialOptions([...args, '--port', value], nic(host)))
  for (const interfaces of [
    nic(peer),
    nic(host, '255.255.255.0'),
    nic(host, '0.0.0.0'),
    nic(host, '255.0.255.0'),
  ])
    assert.throws(() => trialOptions(args, interfaces))
})

test('guest validates its assigned address, destination, invitation and deadline before enrollment', () => {
  const ticket = {
    host,
    peer,
    invite: 'a'.repeat(43),
    projectId: 'de1cbca3-b5e3-48eb-b399-52056d3df11f',
    port: 4861,
    expiresAt: Date.now() + lifetime,
  }
  assert.equal(validateTicket(ticket, nic(peer)), 'https://' + host + ':4861')
  assert.throws(() => validateTicket(ticket, nic(host)))
  for (const change of [
    { host: host + '@example.com' },
    { peer: '192.168.13.41' },
    { host: '8.8.8.8' },
    { invite: 'a'.repeat(42) },
    { projectId: 'https://other' },
    { port: 0 },
    { port: '4861' },
    { expiresAt: Date.now() },
    { expiresAt: Date.now() + 2 * lifetime },
    { expiresAt: null },
  ])
    assert.throws(() => validateTicket({ ...ticket, ...change }, nic(peer)))
})

const windowsBuild =
  process.platform === 'win32' &&
  process.arch === 'x64' &&
  existsSync(new URL('../dist/index.html', import.meta.url))

test(
  'portable ZIP joins with a single-use invitation, delivers via WSS and removes both trial profiles',
  {
    skip: windowsBuild ? false : 'Windows x64 and npm run build required',
    timeout: 90000,
  },
  async (t) => {
    const run = promisify(execFile)
    const trial = await openTrial({ host: '127.0.0.1', peer: '127.0.0.1', port: 0 })
    t.after(trial.close)
    const unpack = await mkdtemp(join(tmpdir(), 'workspace 试用-'))
    t.after(() => rm(unpack, { recursive: true, force: true, maxRetries: 3 }))
    const tar = join(process.env.SystemRoot, 'System32', 'tar.exe')
    await copyFile(trial.zip, join(unpack, 'trial.zip'))
    const { stdout } = await run(tar, ['-tf', 'trial.zip'], { cwd: unpack, windowsHide: true })
    const files = stdout.trim().split(/\r?\n/)
    for (const file of files) {
      assert.doesNotMatch(file, /(^|\/)\.\.?(\/|$)|\\|:|\.key|\.sqlite|endpoint\.json|\.env|relay\/server/)
      assert.match(
        file,
        /^(?:scripts\/lan-guest\.mjs|sdk\/(?:index|process|host|client|template\/driver)\.mjs|plugins\/(?:catalog\.mjs|kude\/(?:codex|claude)\/(?:driver\.mjs|(?:desktop|plugin)\.json)|kude\/deepseek-harness\/(?:desktop|plugin)\.json)|gateway\/(?:schema|message-rows|operator|pending|receipts)\.sql|(?:gateway|knowledge)\/[\w-]+\.mjs|relay\/(?:client|resources|box|library)\.mjs|dist\/(?:index\.html|assets\/(?:(?:index|runtime|rolldown-runtime)-[\w-]+\.js|index-[\w-]+\.css))|node_modules\/(?:tweetnacl\/(?:LICENSE|package\.json|nacl-fast\.js)|ws\/(?:lib\/[\w-]+\.js|index\.js|wrapper\.mjs|package\.json|LICENSE)|(?:react|react-dom|scheduler|lucide-react)\/LICENSE)|Start-Kude\.cmd|package\.json|node\.exe|NODE-LICENSE\.txt|UI-LICENSES\.txt|invitation\.json|trial-ca\.pem)$/,
      )
    }
    const ui = await readFile(new URL('../dist/index.html', import.meta.url), 'utf8')
    for (const [, path] of ui.matchAll(/(?:src|href)="\/(assets\/[^"]+)"/g))
      assert.ok(files.includes('dist/' + path), path)
    assert.equal(files.length, new Set(files).size)
    assert.ok(files.includes('gateway/schema.sql'))
    assert.ok(files.includes('gateway/message-rows.sql'))
    assert.ok(files.includes('gateway/operator.sql'))
    assert.ok(files.includes('gateway/pending.sql'))
    assert.ok(files.includes('gateway/receipts.sql'))
    assert.ok(files.includes('gateway/plugins.mjs'))
    assert.ok(files.includes('relay/library.mjs'))
    assert.ok(files.includes('sdk/index.mjs'))
    assert.ok(files.includes('sdk/host.mjs'))
    assert.ok(files.includes('sdk/client.mjs'))
    assert.ok(files.includes('sdk/process.mjs'))
    assert.ok(files.includes('plugins/kude/deepseek-harness/desktop.json'))
    assert.ok(files.includes('gateway/citation.mjs'))
    assert.ok(files.includes('gateway/attachment.mjs'))
    assert.ok(files.includes('knowledge/query.mjs'))
    assert.ok(files.includes('NODE-LICENSE.txt'))
    if (files.includes('UI-LICENSES.txt')) assert.ok(!files.includes('node_modules/react/LICENSE'))
    else
      for (const name of ['react', 'react-dom', 'scheduler', 'lucide-react'])
        assert.ok(files.includes('node_modules/' + name + '/LICENSE'))
    // Pass the Unicode destination as a Windows working directory. Some
    // builds of tar.exe decode -C using the system ANSI code page.
    await run(tar, ['-xf', 'trial.zip'], { cwd: unpack, windowsHide: true })
    await rm(join(unpack, 'trial.zip'))
    const text = (file) => readFile(join(unpack, file), 'utf8')
    const { name, version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    assert.deepEqual(JSON.parse(await text('package.json')), { name, version, type: 'module' })
    const state = await trial.gateway.action('state')
    assert.equal(state.project.name, projectName)
    assert.equal(state.spaces[0].name, '综合讨论')
    assert.equal(state.relay.admin, true)
    assert.match(state.relay.url, /^http:\/\/127\.0\.0\.1:\d+$/)
    const unprivileged = await fetch(state.relay.url + '/v1/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal((await unprivileged.json()).error, 'invalid_admin_key')
    const ticket = JSON.parse(await text('invitation.json'))
    assert.deepEqual(Object.keys(ticket).sort(), [
      'expiresAt',
      'fingerprint',
      'host',
      'invite',
      'peer',
      'port',
      'projectId',
    ])
    assert.equal(ticket.projectId, state.project.id)
    assert.equal(ticket.invite, state.relay.invite)
    assert.equal(ticket.fingerprint, new X509Certificate(await text('trial-ca.pem')).fingerprint256)
    assert.ok(ticket.expiresAt > Date.now() && ticket.expiresAt <= Date.now() + lifetime)
    const cmd = await text('Start-Kude.cmd')
    assert.match(cmd, /setlocal DisableDelayedExpansion/)
    assert.ok(cmd.includes('pushd "%~dp0" || exit /b 1'))
    assert.ok(cmd.includes('set "NODE_EXTRA_CA_CERTS=trial-ca.pem"'))
    assert.doesNotMatch(cmd, /setx|NODE_TLS_REJECT_UNAUTHORIZED|certutil|netsh|powershell/i)
    assert.ok((await text('NODE-LICENSE.txt')).length > 500)
    for (const file of files) {
      if (file === 'node.exe') continue
      const content = await text(file)
      assert.ok(!content.includes(trial.gateway.url.split('=')[1]))
      assert.ok(!content.includes('PRIVATE KEY-----'))
      if (file !== 'invitation.json') assert.ok(!content.includes(ticket.invite))
    }
    // Exercise the actual bundled node.exe, modules and CA without starting a
    // browser or reading user sessions. Only synthetic human identities post.
    const child = await run(
      join(unpack, 'node.exe'),
      [
        '--input-type=module',
        '-e',
        [
          "import { readFile } from 'node:fs/promises'",
          "import { setTimeout as delay } from 'node:timers/promises'",
          "import assert from 'node:assert/strict'",
          "import { joinTrial } from './scripts/lan-guest.mjs'",
          'delete process.env.NODE_EXTRA_CA_CERTS',
          "const t = JSON.parse(await readFile('invitation.json', 'utf8'))",
          "const args = { ...t, url: 'https://127.0.0.1:' + t.port }",
          'const guest = await joinTrial(args)',
          'try {',
          "  const state = () => guest.gateway.action('state')",
          '  assert.equal((await fetch(guest.gateway.origin)).status, 200)',
          "  await assert.rejects(joinTrial(args), { code: 'invalid_invite' })",
          '  while (!(await state()).agents.some(a => !a.local && a.online)) await delay(40)',
          '  const spaceId = (await state()).spaces[0].id',
          "  const { id } = await guest.gateway.action('send', { projectId:t.projectId, spaceId, kind:'post', to:'*', body:'trial-ok' })",
          "  while (!(await state()).messages.some(m => m.id === id && m.status === 'delivered')) await delay(40)",
          "  console.log('delivered')",
          '} finally { await guest.close() }',
        ].join('\n'),
      ],
      {
        cwd: unpack,
        windowsHide: true,
        timeout: 20000,
        env: { ...process.env, NODE_EXTRA_CA_CERTS: 'trial-ca.pem', TMP: unpack, TEMP: unpack },
      },
    )
    assert.equal(child.stdout.trim(), 'delivered')
    assert.ok(!child.stderr.includes(ticket.invite))
    assert.ok((await trial.gateway.action('state')).messages.some((m) => m.body === 'trial-ok'))
    assert.ok(!(await readdir(unpack)).some((name) => name.startsWith('workspace-guest-')))
    await Promise.all([trial.close(), trial.close()])
    assert.equal(existsSync(dirname(trial.zip)), false)
  },
)
