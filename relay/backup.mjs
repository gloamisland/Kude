// Local administrator command. The relay process never needs the backup key.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

const header = Buffer.from('KUDE-RELAY-1\n')
const prefix = header.length + 12
const tagSize = 16
const privateFile = { flag: 'wx', mode: 0o600 }

async function temporary(parent, action) {
  const dir = await mkdtemp(join(parent, '.kude-backup-'))
  try {
    return await action(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

function inspect(path, restoring = false) {
  const db = new DatabaseSync(path, { readOnly: !restoring })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    db.prepare('SELECT token_hash,project FROM members LIMIT 1').get()
    db.prepare('SELECT id FROM projects LIMIT 1').get()
    db.prepare('SELECT id FROM invitation_records LIMIT 1').get()
    if (
      db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw Error('名册校验未通过')
    if (restoring) {
      // A code consumed after the snapshot must never become usable again.
      db.exec('PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; DELETE FROM invites')
      const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      if (table.get('identity_codes')) db.exec('DELETE FROM identity_codes')
      // A member may have withdrawn consent since this snapshot.
      if (table.get('recovery_contacts')) db.exec('DELETE FROM recovery_contacts')
      db.prepare(
        "UPDATE invitation_records SET result='revoked', closed=?, digest=NULL WHERE closed IS NULL",
      ).run(Date.now())
      db.exec('COMMIT')
    }
  } finally {
    db.close()
  }
}

async function encrypt(dbPath, output, key) {
  await temporary(dirname(dbPath), async (dir) => {
    const snapshot = join(dir, 'snapshot.sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      await backup(db, snapshot)
    } finally {
      db.close()
    }
    await chmod(snapshot, 0o600)
    inspect(snapshot)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(header)
    await temporary(dirname(output), async (dest) => {
      const file = join(dest, 'sealed')
      await writeFile(file, Buffer.concat([header, iv]), privateFile)
      await pipeline(createReadStream(snapshot), cipher, createWriteStream(file, { flags: 'a' }))
      await writeFile(file, cipher.getAuthTag(), { flag: 'a', flush: true })
      // Publish the complete file atomically without overwriting another backup.
      await link(file, output)
    })
  })
}

async function decrypt(input, key, destination) {
  const file = await open(input, 'r')
  try {
    const { size } = await file.stat()
    const start = Buffer.alloc(prefix)
    const tag = Buffer.alloc(tagSize)
    if (
      size <= prefix + tagSize ||
      (await file.read(start, 0, prefix, 0)).bytesRead !== prefix ||
      !start.subarray(0, header.length).equals(header) ||
      (await file.read(tag, 0, tagSize, size - tagSize)).bytesRead !== tagSize
    )
      throw Error('备份格式不正确')
    const cipher = createDecipheriv('aes-256-gcm', key, start.subarray(header.length), {
      authTagLength: tagSize,
    })
    cipher.setAAD(header)
    cipher.setAuthTag(tag)
    const source = file.createReadStream({ start: prefix, end: size - tagSize - 1, autoClose: false })
    await pipeline(
      source,
      cipher,
      destination
        ? createWriteStream(destination, { flags: 'wx', mode: 0o600 })
        : new Writable({
            write(_data, _encoding, done) {
              done()
            },
          }),
    )
  } finally {
    await file.close()
  }
}

async function readKey(path) {
  const file = await open(path, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size !== 32) throw Error('备份密钥格式不正确')
    if (process.platform !== 'win32' && info.mode & 0o077) throw Error('请将备份密钥设置为仅本人可读')
    return await file.readFile()
  } finally {
    await file.close()
  }
}

export async function runBackup(
  args,
  dbPath = process.env.RELAY_DB || join(homedir(), '.tandem-relay', 'directory.sqlite'),
) {
  const [command, keyFile, archive, target] = args
  if (command === 'keygen' && args.length === 2) {
    await writeFile(keyFile, randomBytes(32), { ...privateFile, flush: true })
    return '已生成备份密钥。请另行安全保管，丢失后无法恢复备份。'
  }
  if (!['backup', 'verify', 'restore'].includes(command) || args.length !== (command === 'restore' ? 4 : 3))
    throw Error(
      '用法 node relay/backup.mjs keygen 密钥文件 | backup 密钥文件 备份文件 | verify 密钥文件 备份文件 | restore 密钥文件 备份文件 新目录',
    )
  const key = await readKey(keyFile)
  if (command === 'backup') {
    await encrypt(resolve(dbPath), resolve(archive), key)
    return '中继名册已加密备份。'
  }
  if (command === 'verify') {
    await decrypt(archive, key)
    return '备份认证通过。'
  }
  const dir = resolve(target)
  await mkdir(dir, { mode: 0o700 })
  await temporary(dir, async (temp) => {
    const snapshot = join(temp, 'directory.sqlite')
    await decrypt(archive, key, snapshot)
    inspect(snapshot, true)
    await link(snapshot, join(dir, 'directory.sqlite'))
  })
  return '已恢复到新目录下的 directory.sqlite。旧邀请码已作废。上线前请复核备份后移除的成员及空间权限。'
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBackup(process.argv.slice(2)).then(console.log, (error) => {
    console.error(
      error.code === 'EEXIST'
        ? '目标已存在，请使用新路径。'
        : error.code === 'ENOENT'
          ? '未找到文件或父目录，请检查路径。'
          : error.message.includes('authenticate')
            ? '备份认证失败，请检查密钥和文件。'
            : error.message,
    )
    process.exitCode = 1
  })
}
