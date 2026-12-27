import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

function openssl() {
  if (process.env.OPENSSL_BIN) return process.env.OPENSSL_BIN
  if (process.platform === 'win32') {
    const git = execFileSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true }).trim()
    const native = resolve(git, '../../bin/openssl.exe')
    if (existsSync(native)) return native
  }
  return 'openssl'
}
export function certificates(dir) {
  const config = join(dir, 'test.cnf')
  writeFileSync(
    config,
    `[req]
distinguished_name=subject
prompt=no
[subject]
CN=Kude Loopback
[root]
basicConstraints=critical,CA:true,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
[server]
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:127.0.0.1
`,
  )
  const bin = openssl()
  const run = (...args) =>
    execFileSync(bin, args, {
      cwd: dir,
      env: { ...process.env, OPENSSL_CONF: config },
      stdio: 'pipe',
      timeout: 15000,
      windowsHide: true,
    })
  const request = ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-config', config]
  run(
    ...request,
    '-x509',
    '-subj',
    '/CN=Kude Smoke CA',
    '-days',
    '1',
    '-extensions',
    'root',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
  )
  run(...request, '-keyout', 'server.key', '-out', 'server.csr')
  run(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-days',
    '1',
    '-sha256',
    '-extfile',
    config,
    '-extensions',
    'server',
    '-out',
    'server.pem',
  )
  return { key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.pem')) }
}
