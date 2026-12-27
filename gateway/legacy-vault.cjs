// Temporary app main process only. It has no BrowserWindow and no HTTP interface.
const { app, safeStorage } = require('electron')
const { isAbsolute } = require('node:path')
const { createInterface } = require('node:readline')
const { once } = require('node:events')
const { connect } = require('node:net')
const { WORKSPACE_USER_DATA: profile, TANDEM_HOME: home, WORKSPACE_OPERATION: op } = process.env
if (
  !profile ||
  !home ||
  !isAbsolute(home) ||
  !isAbsolute(profile) ||
  process.stdin.isTTY ||
  process.stdout.isTTY
)
  process.exit(1)
app.setName('协作工作台')
app.setPath('userData', profile)
app.commandLine.appendSwitch('lang', 'en-US')
app.disableHardwareAcceleration()
async function run() {
  const channel = process.env.WORKSPACE_MIGRATION_PIPE
  const auth = process.env.WORKSPACE_MIGRATION_AUTH
  if (!/^\\\\\.\\pipe\\agent-workspace-[\da-f-]{36}$/.test(channel) || !/^[\w-]{43}$/.test(auth)) return 1
  const socket = connect(channel)
  socket.on('error', () => app.exit(1))
  socket.setTimeout(15000, () => app.exit(1))
  const input = createInterface({ input: socket, crlfDelay: Infinity })
  socket.write(auth + '\n')
  const [line] = await once(input, 'line')
  const request = JSON.parse(line)
  if (op !== 'migrate' || !Array.isArray(request) || request.length > 100000) return 11
  await app.whenReady()
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return 12
  for (const value of request) {
    if (typeof value !== 'string' || value.length > 8192) return 13
    const record = await safeStorage.decryptStringAsync(Buffer.from(value, 'base64')).catch(() => null)
    if (!record) return 14
    const { result } = record
    if (!/^[\w-]{43}$/.test(result)) return 15
    await new Promise((ok, fail) =>
      socket.write('credential:' + result + '\n', (err) => (err ? fail(err) : ok())),
    )
  }
  socket.end()
  await once(socket, 'close')
  return 0
}
run().then(
  (code) => app.exit(code),
  () => app.exit(16),
)
