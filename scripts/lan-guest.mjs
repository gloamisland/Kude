import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { isIPv4 } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { openGateway } from '../gateway/index.mjs'
import { checkInvite } from '../relay/client.mjs'

export const projectName = 'Kude 双机试用'
export const lifetime = 60 * 60 * 1000
const root = resolve(import.meta.dirname, '..')

// Only messages authored here may be printed. Gateway errors may contain
// paths, untrusted server input or credentials.
export class TrialError extends Error {}

function privateBits(ip) {
  if (typeof ip !== 'string' || !isIPv4(ip)) return 0
  if (ip.startsWith('10.')) return 8
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 12
  return ip.startsWith('192.168.') ? 16 : 0
}

export function validatePair(local, remote, interfaces = networkInterfaces()) {
  const bits = privateBits(local)
  if (!bits || privateBits(remote) !== bits || local === remote)
    throw new TrialError('请指定同一私有网段内两台不同设备的 IPv4 地址。')
  const address = (ip) => ip.split('.').reduce((n, b) => n * 256 + Number(b), 0)
  const valid = Object.values(interfaces)
    .flat()
    .some((nic) => {
      if (nic?.internal || nic?.address !== local || !isIPv4(nic.netmask)) return false
      const size = 2 ** 32 - address(nic.netmask)
      if (size < 4 || size > 2 ** (32 - bits) || !Number.isInteger(Math.log2(size))) return false
      const start = Math.floor(address(local) / size) * size
      return [local, remote].every((ip) => address(ip) > start && address(ip) < start + size - 1)
    })
  if (!valid) throw new TrialError('请核对本机网卡地址以及两台设备的子网掩码和网段。')
}

export function validateTicket(ticket, interfaces) {
  const { host, peer, port, invite, projectId, expiresAt } = ticket ?? {}
  validatePair(peer, host, interfaces)
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof invite !== 'string' ||
    !/^[\w-]{43}$/.test(invite) ||
    typeof projectId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(projectId)
  )
    throw new TrialError('试用包中的地址或邀请格式错误，请重新获取。')
  if (
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now() ||
    expiresAt > Date.now() + lifetime + 60000
  )
    throw new TrialError('试用包已过期或时间不符。请核对两台设备的时间并向主机索取新包。')
  return 'https://' + host + ':' + port
}

// Called only after the local user has seen and accepted the destination.
export async function joinTrial({ url, invite, projectId }) {
  if ((await checkInvite({ url, invite })) !== projectId)
    throw new TrialError('邀请与试用项目不匹配，请向主机索取新包。')
  const dir = await mkdtemp(join(tmpdir(), 'workspace-guest-'))
  let gateway
  async function close() {
    try {
      await gateway?.close()
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
  try {
    gateway = await openGateway({ dir, demo: false })
    await gateway.action('joinProject', { url, invite, owner: '笔记本' })
    return { gateway, close }
  } catch (error) {
    await close()
    throw error
  }
}

function openLocalPage(gateway) {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#session=[\w-]{43}$/.test(gateway.url))
    throw new TrialError('无法打开本地试用页。')
  // Never put the authenticated URL in a generated file or the console.
  const child = spawn(join(process.env.SystemRoot, 'explorer.exe'), [gateway.url], {
    windowsHide: true,
    stdio: 'ignore',
  })
  child.on('error', () => console.error('未能打开默认浏览器，请检查 Windows 默认应用后输入 O 回车重试。'))
  child.unref()
}

export async function trialConsole({ expiresAt, confirm, start }) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0')
    throw new TrialError('请启用 Node 的 TLS 证书验证后重试。')
  console.log(projectName + ' / 综合讨论 · 最晚结束于 ' + new Date(expiresAt).toLocaleString())
  const ui = createInterface({ input: process.stdin, output: process.stdout })
  const stop = () => ui.close()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']
  for (const signal of signals) process.on(signal, stop)
  ui.on('SIGINT', stop)
  const timer = setTimeout(stop, Math.max(0, expiresAt - Date.now()))
  let session
  try {
    const lines = ui[Symbol.asyncIterator]()
    if (confirm) {
      console.log(confirm)
      if ((await lines.next()).value?.trim().toUpperCase() !== 'Y') return
    }
    if (ui.closed || Date.now() >= expiresAt) return
    session = await start()
    if (ui.closed || Date.now() >= expiresAt) return
    console.log('浏览器只访问本机，窗口须保持开启。输入 O 回车重新打开，直接回车结束并清理本机试用数据。')
    openLocalPage(session.gateway)
    for await (const line of lines) {
      if (!line.trim()) return
      if (line.trim().toUpperCase() === 'O') openLocalPage(session.gateway)
    }
  } finally {
    clearTimeout(timer)
    ui.close()
    try {
      await session?.close()
    } finally {
      for (const signal of signals) process.off(signal, stop)
    }
  }
}

async function guest() {
  const caPath = join(root, 'trial-ca.pem')
  // Node reads its extra trust roots at startup. Do not pass this setting
  // on to browsers, Git, or any programs the user decides to launch later.
  const caEnv = process.env.NODE_EXTRA_CA_CERTS
  delete process.env.NODE_EXTRA_CA_CERTS
  if (!caEnv || (await realpath(caEnv)) !== (await realpath(caPath)))
    throw new TrialError('请解压整个试用包并双击 Start-Kude.cmd。')
  const ticket = JSON.parse(await readFile(join(root, 'invitation.json'), 'utf8'))
  const url = validateTicket(ticket)
  const ca = new X509Certificate(await readFile(caPath))
  if (!ca.ca || ca.fingerprint256 !== ticket.fingerprint)
    throw new TrialError('试用包证书不匹配，请向主机索取新包。')
  await trialConsole({
    expiresAt: ticket.expiresAt,
    confirm: [
      '本机 ' + ticket.peer + ' → 主机 ' + url,
      '请向主机核对以上项目和地址。邀请码仅可使用一次，退出后请自行删除解压目录和压缩包。',
      '输入 Y 回车加入，其他输入取消。',
    ].join('\n'),
    start: () => joinTrial({ ...ticket, url }),
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  guest().catch((error) => {
    console.error(
      error instanceof TrialError
        ? error.message
        : error.code === 'invalid_invite'
          ? '邀请已使用或失效，请向主机索取新包。'
          : '试用失败。请确认已完整解压、主机仍在线且网络可达，或向主机索取新包。',
    )
    process.exitCode = 1
  })
}
