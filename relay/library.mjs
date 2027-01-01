// Shared content is intentionally separate from both the relay directory and chat.
// Only the authenticated membership supplies project and author. User-entered
// paths are logical names; no part of them is resolved against the filesystem.
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join, resolve, isAbsolute } from 'node:path'
import { mkdirSync, lstatSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
const hash = (text) => createHash('sha256').update(text).digest('hex')
// The desktop finder can request a short match. Catalogs and agent requests
// remain metadata-only. Never turn an empty query into a preview of all files.
function matchDocument(items, meta, q, load, excerpts) {
  if (!q || meta.path.toLowerCase().includes(q)) return items.push(meta)
  const body = load()
  const at = body.toLowerCase().indexOf(q)
  if (at < 0) return
  if (excerpts === true && items.length < 80) {
    const left = Math.max(0, at - 24)
    const end = at + q.length + 80
    meta.excerpt = ((left ? '…' : '') + body.slice(left, end) + (end < body.length ? '…' : '')).toWellFormed()
  }
  items.push(meta)
}
function ensure(ok, code = 'invalid_document', status = 400) {
  if (!ok) throw Object.assign(Error(code), { code, status })
}
const folder = (base, id) => {
  ensure(/^[a-f0-9]{64}$/.test(id))
  const dir = join(base, id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  ensure(lstatSync(dir).isDirectory(), 'library_unavailable', 503)
  return dir
}
// Only the server operator selects files. Never resolve an HTTP path against
// the filesystem. Other connectors can supply the same list/read interface.
export function directorySources(config = []) {
  ensure(Array.isArray(config))
  const routes = new Map()
  for (const { project, folder, root, files } of config) {
    const segment = (s) =>
      typeof s === 'string' &&
      s.length > 0 &&
      s.trim() === s &&
      !s.startsWith('.') &&
      !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(s)
    ensure(
      typeof project === 'string' &&
        project.length &&
        segment(folder) &&
        isAbsolute(root) &&
        resolve(root) !== resolve(root, '..') &&
        Array.isArray(files) &&
        files.length,
    )
    if (!routes.has(project)) routes.set(project, new Map())
    const paths = routes.get(project)
    for (const file of files) {
      ensure(typeof file === 'string' && file.split('/').every(segment) && /\.(md|txt|csv)$/i.test(file))
      const path = folder + '/' + file
      ensure(path.length <= 200 && !paths.has(path) && paths.size < 128)
      paths.set(path, { root: resolve(root), parts: file.split('/') })
    }
  }
  return routes
}

async function external(db, config, project, path, body) {
  const { lstat, open } = await import('node:fs/promises')
  const { root, parts } = config
  let file = root
  try {
    for (const part of parts) {
      ensure((await lstat(file)).isDirectory())
      file = join(file, part)
    }
    const before = await lstat(file)
    ensure(before.isFile() && before.nlink === 1 && before.size <= 49152)
    const f = await open(file, 'r')
    try {
      const info = await f.stat()
      ensure(
        info.isFile() &&
          info.dev === before.dev &&
          info.ino === before.ino &&
          info.size === before.size &&
          info.nlink === 1,
      )
      const bytes = Buffer.alloc(info.size + 1)
      let n = 0
      while (n < bytes.length) {
        const r = await f.read(bytes, n, bytes.length - n, n)
        if (!r.bytesRead) break
        n += r.bytesRead
      }
      ensure(n === info.size && (await f.stat()).mtimeMs === info.mtimeMs)
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n))
      ensure(!text.includes('\0'))
      const digest = hash(text)
      const { version } = db
        .prepare(
          'INSERT INTO source_versions VALUES(?,?,?,1) ON CONFLICT(project,path) DO UPDATE SET version=version+(digest<>excluded.digest),digest=excluded.digest RETURNING version',
        )
        .get(project, path, digest)
      return {
        path,
        version,
        snapshotId: String(version),
        readOnly: true,
        updated: Math.floor(info.mtimeMs),
        author: '外部目录',
        ...(body ? { content: text } : {}),
      }
    } finally {
      await f.close()
    }
  } catch {
    ensure(false, 'library_unavailable', 503)
  }
}

export function openLibrary(dir, sources = []) {
  const routes = directorySources(sources)
  const active = new Map()
  let db
  return {
    close() {
      db?.close()
    },
    async call(user, input) {
      if (!db) {
        if (dir !== ':memory:') mkdirSync(dir, { recursive: true, mode: 0o700 })
        const store = new DatabaseSync(dir === ':memory:' ? dir : join(resolve(dir), 'catalog.sqlite'))
        store.exec('PRAGMA journal_mode=WAL;PRAGMA busy_timeout=3000')
        db = store
      }
      const root = dir === ':memory:' ? null : dir
      const paths = routes.get(user.project)
      if (!paths) return library(db, user, input, root)
      db.exec(
        'CREATE TABLE IF NOT EXISTS source_versions(project TEXT,path TEXT,digest TEXT,version INTEGER,PRIMARY KEY(project,path)) STRICT',
      )
      const { path, op } = input
      // Never shadow existing project documents. Reserve only explicit names.
      const existing = library(db, user, { op: 'list' }, root).items
      const internal = new Set(existing.map((r) => r.path))
      const load = (key) => {
        const id = JSON.stringify([user.project, key])
        if (!active.has(id))
          active.set(
            id,
            external(db, paths.get(key), user.project, key, true).finally(() => active.delete(id)),
          )
        return active.get(id)
      }
      if (op === 'list') {
        const result = library(db, user, input, root)
        const q = String(input.query || '')
          .toLowerCase()
          .trim()
        const keys = [...paths.keys()].filter((k) => !internal.has(k))
        for (let i = 0; i < keys.length; i += 8) {
          const batch = await Promise.allSettled(keys.slice(i, i + 8).map(load))
          for (const [j, r] of batch.entries()) {
            if (r.status === 'rejected') {
              result.unavailable = (result.unavailable || 0) + 1
              continue
            }
            const { content, ...meta } = r.value
            matchDocument(result.items, meta, q, () => content, input.excerpts)
          }
        }
        result.items.sort((a, b) => b.updated - a.updated)
        return result
      }
      if (!paths.has(path) || internal.has(path)) return library(db, user, input, root)
      ensure(op === 'read' || op === 'history', 'document_readonly', 403)
      const { content, ...meta } = await load(path)
      ensure(input.version == null || meta.version === input.version, 'document_conflict', 409)
      return op === 'read' ? { ...meta, content } : { items: [meta] }
    },
  }
}
export function library(db, user, input, root) {
  const { project, owner, id } = user
  const { op, path, base, content, version } = input
  ensure(typeof project === 'string' && project.length > 0)
  db.exec(
    'CREATE TABLE IF NOT EXISTS library_revisions(project TEXT NOT NULL,path TEXT NOT NULL,version INTEGER NOT NULL,author TEXT NOT NULL,member TEXT NOT NULL,updated INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(project,path,version)) STRICT',
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS library_assets(project TEXT,path TEXT,version INTEGER,mime TEXT,data BLOB,PRIMARY KEY(project,path,version)) STRICT',
  )
  const columns = 'path,version,author,member,updated'
  const metadata = (r) => ({ ...r, snapshotId: String(r.version) })
  const validPath =
    typeof path === 'string' &&
    path === path.trim() &&
    path.length <= 200 &&
    path
      .split('/')
      .every((s) => s.trim() === s && s && s !== '.' && s !== '..' && !/[\\\x00-\x1f\x7f]/.test(s))
  const filename = (body) => {
    ensure(/^[a-f0-9]{64}-[a-f0-9-]{36}\.md$/.test(body), 'library_unavailable', 503)
    return join(folder(root, hash(project)), body)
  }
  function read(r) {
    if (!root) return r.body
    const file = filename(r.body)
    const stat = lstatSync(file)
    ensure(stat.isFile() && stat.size <= 49152, 'library_unavailable', 503)
    const text = readFileSync(file, 'utf8')
    ensure(hash(text) === r.body.slice(0, 64), 'library_unavailable', 503)
    return text
  }
  if (op === 'list') {
    const q = String(input.query || '')
      .trim()
      .toLowerCase()
    ensure(q.length <= 256)
    const rows = db
      .prepare(
        'SELECT ' +
          columns +
          ',body FROM library_revisions WHERE project=? AND (path,version) IN (SELECT path,max(version) FROM library_revisions WHERE project=? GROUP BY path) ORDER BY updated DESC,path',
      )
      .all(project, project)
    const items = []
    for (const r of rows) {
      const { body, ...meta } = r
      matchDocument(items, metadata(meta), q, () => read(r), input.excerpts)
    }
    return { items }
  }
  ensure(validPath)
  if (op === 'history')
    return {
      items: db
        .prepare(
          'SELECT ' + columns + ' FROM library_revisions WHERE project=? AND path=? ORDER BY version DESC',
        )
        .all(project, path)
        .map(metadata),
    }
  const last = () =>
    db
      .prepare(
        'SELECT ' +
          columns +
          ',body FROM library_revisions WHERE project=? AND path=? ORDER BY version DESC LIMIT 1',
      )
      .get(project, path)
  if (op === 'read') {
    const r =
      version == null
        ? last()
        : db
            .prepare(
              'SELECT ' + columns + ',body FROM library_revisions WHERE project=? AND path=? AND version=?',
            )
            .get(project, path, version)
    ensure(r, 'document_missing', 404)
    const { body, ...meta } = r
    const asset = db
      .prepare(
        'SELECT mime,data FROM library_assets WHERE project=? AND path=? AND version<=? ORDER BY version DESC LIMIT 1',
      )
      .get(project, path, r.version)
    return {
      ...metadata(meta),
      content: read(r),
      ...(asset
        ? {
            mediaType: asset.mime,
            bytes: asset.data.length,
            ...(input.metadataOnly === true ? {} : { asset: Buffer.from(asset.data).toString('base64') }),
          }
        : {}),
    }
  }
  ensure(
    op === 'save' &&
      Number.isSafeInteger(base) &&
      base >= 0 &&
      typeof content === 'string' &&
      content.trim() &&
      !content.includes('\0') &&
      Buffer.byteLength(content) <= 49152,
  )
  db.exec('BEGIN IMMEDIATE')
  let file
  try {
    const prev = last()
    ensure(base === (prev?.version ?? 0), 'document_conflict', 409)
    const count = db
      .prepare(
        'SELECT count(*) AS revisions,count(DISTINCT path) AS docs FROM library_revisions WHERE project=?',
      )
      .get(project)
    ensure(count.revisions < 8192 && (prev || count.docs < 512), 'library_full', 413)
    if (input.asset != null) {
      ensure(typeof input.asset === 'string' && input.asset.length <= 1398104)
      const bytes = Buffer.from(input.asset, 'base64')
      ensure(bytes.length <= 1048576 && bytes.toString('base64') === input.asset)
      const mime =
        bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
          ? 'image/png'
          : bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
            ? 'image/jpeg'
            : bytes.subarray(0, 5).toString('hex') === '255044462d'
              ? 'application/pdf'
              : ''
      ensure(mime)
      const used = db
        .prepare('SELECT COALESCE(SUM(length(data)),0) n FROM library_assets WHERE project=?')
        .get(project).n
      ensure(used + bytes.length <= 134217728, 'library_full', 413)
      db.prepare('INSERT INTO library_assets VALUES(?,?,?,?,?)').run(project, path, base + 1, mime, bytes)
    }
    const key = root ? hash(content) + '-' + randomUUID() + '.md' : content
    if (root) {
      const target = filename(key)
      writeFileSync(target, content, { flag: 'wx', mode: 0o600, flush: true })
      file = target
    }
    const updated = Date.now()
    db.prepare('INSERT INTO library_revisions VALUES(?,?,?,?,?,?,?)').run(
      project,
      path,
      base + 1,
      owner,
      id,
      updated,
      key,
    )
    db.exec('COMMIT')
    return metadata({ path, version: base + 1, author: owner, member: id, updated })
  } catch (e) {
    db.exec('ROLLBACK')
    if (file)
      try {
        unlinkSync(file)
      } catch {}
    throw e
  }
}
