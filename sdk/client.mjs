import { request } from 'node:http'
import { createHmac } from 'node:crypto'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { readFile, lstat } from 'node:fs/promises'

const bindings = new WeakMap()
export function sameBinding(a, b) {
  return bindings.has(a) && bindings.get(a) === bindings.get(b)
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
async function read(path) {
  const info = await lstat(path)
  if (!info.isFile() || info.size > 16384) throw Error('会话授权不可用')
  return JSON.parse(await readFile(path, 'utf8'))
}

// This is a private handoff between the local driver and its host extension.
// Never make the descriptor, ticket, raw delivery object or credentials model inputs.
export function sessionTools({ pluginId, sessionId, notice, signal, host = "Other" }) {
  const { file, id, action } = notice
  if (
    typeof file !== 'string' ||
    !isAbsolute(file) ||
    basename(dirname(file)) !== 'pairings' ||
    !uuid.test(basename(file, '.json')) ||
    !file.endsWith('.json') ||
    !uuid.test(id) ||
    !['receive', 'ask_approved', 'answer_approved', 'draft_answer'].includes(action) ||
    !/^[A-Za-z0-9_.:-]{1,128}$/.test(sessionId)
  )
    throw Error('无效的会话通知')
  async function send(op, args) {
    signal?.throwIfAborted()
    const [pair, endpoint] = await Promise.all([read(file), read(join(dirname(file), '..', 'endpoint.json'))])
    const { instance, port, projectId, agentId, code, token } = pair
    if (
      !instance ||
      instance !== endpoint.instance ||
      !Number.isInteger(port) ||
      port !== endpoint.port ||
      code + '.json' !== basename(file) ||
      pair.pluginId !== pluginId ||
      pair.host !== host ||
      !/^[-\w]{43}$/.test(token)
    )
      throw Error('原会话已变更，请重新接入')
    const proof = createHmac('sha256', token).update(sessionId).digest('hex')
    const body = JSON.stringify({ projectId, agentId, code, proof, op, args })
    const cancellation = AbortSignal.timeout(65000)
    return new Promise((resolve, reject) => {
      const failure = () => reject(Error('无法确认调用结果，请核对原讨论，不要自动重发'))
      const req = request(
        {
          method: 'POST',
          hostname: '127.0.0.1',
          port,
          path: '/current',
          agent: false,
          signal: signal ? AbortSignal.any([signal, cancellation]) : cancellation,
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (res) => {
          const parts = []
          res.on('data', (p) => parts.push(p))
          res.on('error', failure)
          res.on('end', () => {
            try {
              const result = JSON.parse(Buffer.concat(parts).toString('utf8'))
              if (res.statusCode !== 200) return reject(Error(result.error || '请求失败'))
              resolve(result)
            } catch {
              failure()
            }
          })
        },
      )
      req.on('error', failure)
      req.end(body)
    })
  }
  let catalog
  const list = () =>
    (catalog ??= send('help', {}).then((items) => Object.freeze(items.map((item) => Object.freeze(item)))))
  const tools = Object.freeze({
    action,
    handshake: action === 'receive' && notice.handshake === true,
    contextStamp: () => send('context_stamp', {}),
    list,
    async call(name, args = {}) {
      if (!(await list()).some((t) => t.name === name)) throw Error('未知项目工具')
      return send(name, args)
    },
    async perform(args = {}) {
      if (action === 'receive') return send('check_inbox', { triggeredOnly: true, noticeId: id })
      return send(action, { ...args, ticket: id })
    },
  })
  bindings.set(tools, file)
  return tools
}
