import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { branchName, filePath, filesAt, git, readBlob, remoteName, search, sha, text } from './git.mjs'
import {
  changedPaths,
  inspectDiff,
  inspectReferences,
  previousObjects,
  reapplyProposal,
  linkedChanges,
} from './changes.mjs'

const fields = 'id, path, author, note, status, base, revision, branch, createdAt, updatedAt'
const stale = '发布分支已有新提交，请根据最新版本重新提议并审核'
const identity = {
  GIT_AUTHOR_NAME: 'Kude',
  GIT_AUTHOR_EMAIL: 'workspace@localhost',
  GIT_COMMITTER_NAME: 'Kude',
  GIT_COMMITTER_EMAIL: 'workspace@localhost',
}

function ensureEditable(files, path) {
  const normalized = path.normalize('NFC').toLowerCase()
  for (const key of files.keys()) {
    if (key === path) continue
    const candidate = key.normalize('NFC').toLowerCase()
    if (
      candidate === normalized ||
      candidate.startsWith(normalized + '/') ||
      normalized.startsWith(candidate + '/')
    ) {
      throw new Error('路径与现有文件、目录或符号链接冲突')
    }
  }
}

// Build an immutable one-file change in a temporary Git index. No checkout, clean
// filters, user commits, staged files, or arbitrary pathspecs are involved.
async function draft(dir, path, content, mode, base, id) {
  const index = join(dir, 'review-' + id + '.index')
  const env = { GIT_INDEX_FILE: index }
  const object = sha(await git(dir, ['hash-object', '-w', '--stdin'], { input: content }))
  try {
    await git(dir, ['read-tree', base], { env })
    await git(dir, ['update-index', '--add', '--cacheinfo', mode + ',' + object + ',' + path], { env })
    const tree = sha(await git(dir, ['write-tree'], { env }))
    const changed = await git(dir, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--name-only',
      '-z',
      base,
      tree,
    ])
    if (changed.toString() !== path + '\0') throw new Error('变更范围异常，请检查目标路径')
    const revision = sha(
      await git(dir, ['commit-tree', tree, '-p', base], {
        input: 'Update ' + path + '\n',
        env: identity,
      }),
    )
    await git(dir, ['update-ref', 'refs/local-proposals/' + id, revision])
    return { revision, object }
  } finally {
    await unlink(index).catch(() => {})
  }
}

export class Knowledge {
  #root
  #db
  #source
  // Per-process snapshot handle. A Git commit alone cannot distinguish two
  // origins (or branches) pointing at the same tree.
  #snapshotId = randomUUID()
  #error = ''
  #tree
  #tail = Promise.resolve()
  #pending = 0
  #scans = 0
  #closed = false
  #syncing
  #refreshing = false
  #historyCount = 0
  #readsVersion = 0
  #readCache = new Map()

  constructor(dataDir) {
    this.#root = resolve(dataDir)
    mkdirSync(this.#root, { recursive: true, mode: 0o700 })
    this.#db = new DatabaseSync(join(this.#root, 'knowledge.sqlite'))
    try {
      this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      -- Make the schema and historical backfill one atomic change.
      BEGIN;
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY, remote TEXT NOT NULL, branch TEXT NOT NULL,
        head TEXT NOT NULL, lastSync INTEGER NOT NULL, active INTEGER NOT NULL,
        UNIQUE(remote, branch)
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        source TEXT NOT NULL, version TEXT NOT NULL, PRIMARY KEY (source, version)
      );
      CREATE TABLE IF NOT EXISTS failed_sync (source TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS sync_history (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, base TEXT, head TEXT NOT NULL,
        at INTEGER NOT NULL, summary TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recent_sync ON sync_history(source, id DESC);
      INSERT INTO sync_history(source,base,head,at,summary)
        SELECT id,NULL,head,lastSync,'' FROM sources
        WHERE NOT EXISTS (SELECT 1 FROM sync_history WHERE source=sources.id);
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, path TEXT NOT NULL,
        author TEXT NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL,
        base TEXT NOT NULL, revision TEXT NOT NULL, object TEXT NOT NULL,
        branch TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS current_proposals ON proposals(source, status, path);
      CREATE TABLE IF NOT EXISTS proposal_targets (
        proposal TEXT PRIMARY KEY, remote TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS proposal_questions (
        proposal TEXT PRIMARY KEY, question TEXT NOT NULL, stamp TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS proposal_revisions (
        earlier TEXT PRIMARY KEY, later TEXT NOT NULL UNIQUE
      );
      COMMIT;
      `)
    } catch (error) {
      this.#db.close()
      throw error
    }
    this.#source = this.#db.prepare('SELECT * FROM sources WHERE active=1').get()
    if (this.#source) {
      this.#historyCount = this.#count(this.#source)
      if (this.#db.prepare('SELECT 1 FROM failed_sync WHERE source=?').get(this.#source.id))
        this.#error = '上次同步失败，当前显示本机保存的版本。请重新同步。'
    }
  }

  status() {
    const { remote = '', branch = '', head = '', lastSync = 0 } = this.#source || {}
    return {
      configured: !!head,
      remote,
      branch,
      head,
      lastSync,
      busy: !!this.#pending,
      onlyLocalScans: this.#pending > 0 && this.#scans === this.#pending,
      syncing: this.#refreshing,
      error: this.#error,
      sourceId: this.#source?.id || '',
      snapshotId: head ? this.#snapshotId : null,
      historyCount: this.#historyCount,
      readsVersion: this.#readsVersion,
    }
  }

  #count(source) {
    return this.#db.prepare('SELECT COUNT(*) AS n FROM sync_history WHERE source=?').get(source.id).n
  }

  proposals() {
    if (!this.#source) return []
    return this.#db
      .prepare('SELECT ' + fields + ' FROM proposals WHERE source=? ORDER BY createdAt DESC')
      .all(this.#source.id)
      .map((p) => ({ ...p }))
  }

  #find(id) {
    const row = this.#db
      .prepare('SELECT ' + fields + ' FROM proposals WHERE source=? AND id=?')
      .get(this.#source.id, String(id))
    if (!row) throw new Error('未找到当前仓库的提议')
    return { ...row }
  }

  // A single queue per project prevents a reconfiguration during approval.
  #with(task, needsSource = true, scan = false) {
    if (this.#closed) return Promise.reject(new Error('项目资料已关闭'))
    this.#pending++
    if (scan) this.#scans++
    const job = this.#tail
      .then(() => {
        if (needsSource && !this.#source) throw new Error('请先连接项目 Git 仓库')
        return task(this.#source)
      })
      .finally(() => {
        if (scan) this.#scans--
        if (--this.#pending === 0 && this.#closed) this.#db.close()
      })
    this.#tail = job.catch(() => {})
    return job
  }

  close() {
    if (!this.#closed && !this.#pending) this.#db.close()
    this.#closed = true
    return this.#tail
  }

  #dir(source) {
    return join(this.#root, source.id + '.git')
  }

  async configure({ remote, branch } = {}, validate = () => {}) {
    await this.#with(async () => {
      validate()
      const url = await remoteName(remote)
      if (!branch) {
        validate()
        const response = await git(this.#root, ['ls-remote', '--symref', '--', url, 'HEAD'], { remote: url })
        branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(response.toString())?.[1]
        if (!branch) throw new Error('无法确定默认分支，请指定已有分支。空仓库需先完成首次提交')
      }
      branchName(branch)
      const source = this.#db
        .prepare('SELECT * FROM sources WHERE remote=? AND branch=?')
        .get(url, branch) ?? { id: randomUUID(), remote: url, branch }
      const dir = this.#dir(source)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      await git(dir, ['init', '--bare', '--quiet', '--object-format=sha1'])
      validate()
      await this.#refresh(source, validate)
    }, false)
    return this.status()
  }

  sync() {
    if (!this.#syncing) {
      this.#syncing = this.#with((source) => this.#refresh(source))
        .then(() => this.status())
        .finally(() => {
          this.#syncing = undefined
        })
    }
    return this.#syncing
  }

  async #refresh(source, validate = () => {}) {
    const { remote, branch, id } = source
    const dir = this.#dir(source)
    let checking = false
    this.#refreshing = true
    try {
      const target = 'refs/gateway/current'
      await git(
        dir,
        [
          'fetch',
          '--quiet',
          '--no-tags',
          '--no-write-fetch-head',
          '--',
          remote,
          '+refs/heads/' + branch + ':' + target,
        ],
        { remote },
      )
      const head = sha(await git(dir, ['rev-parse', '--verify', target + '^{commit}']))
      const files = await this.#files(source, head)
      let summary = ''
      if (head !== source.head) {
        await git(dir, ['update-ref', 'refs/snapshots/' + head, head])
        const headline = await git(dir, [
          'log',
          '-1',
          '--no-show-signature',
          '--format=%s',
          head,
          '--',
        ]).catch(() => '')
        summary = headline.toString().trim().slice(0, 220)
      }
      // A recommendation may have been replaced while Git was fetching.
      // Recheck immediately before switching the active source and snapshot.
      checking = true
      validate()
      checking = false
      const now = Date.now()
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        this.#db.prepare('UPDATE sources SET active=0 WHERE active=1').run()
        this.#db
          .prepare(
            `INSERT INTO sources(id,remote,branch,head,lastSync,active) VALUES (?,?,?,?,?,1)
          ON CONFLICT(id) DO UPDATE SET head=excluded.head, lastSync=excluded.lastSync, active=1`,
          )
          .run(id, remote, branch, head, now)
        this.#db.prepare('INSERT OR IGNORE INTO snapshots VALUES (?,?)').run(id, head)
        this.#db.prepare('DELETE FROM failed_sync WHERE source=?').run(id)
        if (head !== source.head) {
          this.#db
            .prepare('INSERT INTO sync_history(source,base,head,at,summary) VALUES(?,?,?,?,?)')
            .run(id, source.head ?? null, head, now, summary)
        }
        this.#db
          .prepare(
            "UPDATE proposals SET status='stale', updatedAt=? WHERE source=? AND status='pending' AND base<>?",
          )
          .run(now, id, head)
        const pushed = this.#db
          .prepare("SELECT id,path,object FROM proposals WHERE source=? AND status='pushed'")
          .all(id)
        const publish = this.#db.prepare("UPDATE proposals SET status='published', updatedAt=? WHERE id=?")
        for (const item of pushed) {
          // Squash merges are also recognized by matching the exact approved blob.
          const file = files.get(item.path)
          if (file?.regular && file.object === item.object) publish.run(now, item.id)
        }
        this.#db.exec('COMMIT')
      } catch (error) {
        this.#db.exec('ROLLBACK')
        throw error
      }
      if (this.#source?.id !== id) this.#readCache.clear()
      if (this.#source?.id !== id || this.#source?.head !== head) {
        this.#historyCount = this.#count(source)
        this.#snapshotId = randomUUID()
      }
      this.#source = { id, remote, branch, head, lastSync: now }
      this.#tree = { id, version: head, files }
      this.#error = ''
    } catch (error) {
      if (!checking && id === this.#source?.id) {
        this.#error = error.message
        // Persist the stale flag, never the remote's error text.
        this.#db.prepare('INSERT OR IGNORE INTO failed_sync VALUES (?)').run(id)
      }
      throw error
    } finally {
      this.#refreshing = false
    }
  }

  async #files(source, version) {
    if (this.#tree?.id === source.id && this.#tree.version === version) return this.#tree.files
    const files = await filesAt(this.#dir(source), version)
    if (version === source.head) this.#tree = { id: source.id, version, files }
    return files
  }

  list(query = '', { excerpts = true, mode, expectedSnapshot } = {}) {
    return this.#scan(async (source) => {
      this.#expect(expectedSnapshot)
      return search(
        this.#dir(source),
        source.head,
        await this.#files(source, source.head),
        query,
        excerpts,
        mode,
      )
    })
  }

  // The overview and the agent can check references at the same time.
  // Only these bounded local reads are safe to wait behind in a brief.
  #scan(task) {
    return this.#with(task, true, true)
  }

  // Local desktop only. "Published" records a past merge. Only offer the
  // shortcut while the current tree still contains the exact reviewed file.
  publishedSources(id = null) {
    return this.#scan(async (source) => {
      const files = await this.#files(source, source.head)
      const records = this.#db
        .prepare(
          `
        SELECT p.id,p.path,p.object,q.question FROM proposals p
        JOIN proposal_questions q ON q.proposal=p.id
        WHERE p.source=? AND p.status='published' AND (? IS NULL OR p.id=?)
        ORDER BY p.updatedAt DESC,p.id`,
        )
        .all(source.id, id, id)
      return records
        .filter((row) => {
          const file = files.get(row.path)
          return file?.regular && file.object === row.object
        })
        .map(({ id, path, question }) => ({ id, path, question }))
    })
  }

  references(paths = []) {
    return this.#scan(async (source) => {
      const previous = this.#db
        .prepare(
          'SELECT head FROM sync_history WHERE source=? AND head<>? GROUP BY head ORDER BY MAX(id) DESC LIMIT 8',
        )
        .all(source.id, source.head)
      const files = await this.#files(source, source.head)
      const result = await inspectReferences(this.#dir(source), files, paths, previous)
      return { head: source.head, ...result }
    })
  }

  #expect(snapshotId) {
    if (snapshotId !== undefined && snapshotId !== this.#snapshotId)
      throw new Error('项目资料快照已变化，请重新获取简报并核对来源和版本')
  }

  read(path, version, expectedSnapshot) {
    return this.#scan(async (source) => {
      this.#expect(expectedSnapshot)
      filePath(path)
      version ??= source.head
      if (
        typeof version !== 'string' ||
        !this.#db.prepare('SELECT 1 FROM snapshots WHERE source=? AND version=?').get(source.id, version)
      )
        throw new Error('只能读取已同步的发布版本')
      const entry = (await this.#files(source, version)).get(path)
      const content = await readBlob(this.#dir(source), entry)
      this.#cache(version + ':' + path, entry.object)
      this.#readsVersion++
      return { path, content, version }
    })
  }

  #cache(key, object) {
    if (this.#readCache.size >= 4096) this.#readCache.delete(this.#readCache.keys().next().value)
    this.#readCache.set(key, object)
  }

  #known(source, version) {
    return (
      typeof version === 'string' &&
      /^[a-f0-9]{40}$/.test(version) &&
      !!this.#db.prepare('SELECT 1 FROM snapshots WHERE source=? AND version=?').get(source.id, version)
    )
  }

  async #affected(source, readers, limit) {
    const { head } = source
    const changes = [],
      queue = []
    const known = new Map(),
      missing = new Set()
    let truncated = false
    outer: for (const { reads, id, name } of readers) {
      for (const path in reads) {
        if (!Object.hasOwn(reads, path)) continue
        const base = reads[path]
        if (base === head) continue
        if (queue.length >= 2048) {
          truncated = true
          break outer
        }
        if (!known.has(base)) known.set(base, this.#known(source, base))
        if (!known.get(base)) continue
        filePath(path)
        const key = base + ':' + path
        if (!this.#readCache.has(key)) missing.add(key)
        queue.push({ id, name, path, head, base, key })
      }
    }
    if (!queue.length) return { changes, truncated }
    const files = await this.#files(source, head)
    const keys = [...missing]
    const old = await previousObjects(this.#dir(source), keys)
    const lookedUp = new Map(keys.map((key, i) => [key, old[i]]))
    const documents = []
    for (const { path, base, id, name, key } of queue) {
      const current = files.get(path)
      const original = lookedUp.get(key) || this.#readCache.get(key)
      if (current?.regular && current.object === original) {
        if (/\.(md|markdown)$/i.test(path)) documents.push({ path, base, key, id, name })
        continue
      }
      if (changes.length >= limit) {
        truncated = true
        break
      }
      changes.push({ path, base, head, ...(id ? { id, name } : {}) })
    }
    for (const [key, value] of lookedUp) this.#cache(key, value)
    if (!truncated && documents.length) {
      const linked = await linkedChanges(this.#dir(source), files, documents)
      for (const { key, path, base, id, name } of documents) {
        const detail = linked.get(key)
        if (!detail) continue
        if (changes.length >= limit) {
          truncated = true
          break
        }
        changes.push({ path, base, head, ...detail, ...(id ? { id, name } : {}) })
      }
    }
    return { changes, truncated }
  }

  checkUpdates(reads = {}) {
    return this.#scan(async (source) => {
      const { changes, truncated } = await this.#affected(source, [{ reads }], 80)
      return {
        head: source.head,
        lastSync: source.lastSync,
        stale: !!this.#error,
        changes,
        ...(truncated ? { truncated } : {}),
      }
    })
  }

  // Inspect only the selected session's references. Reuse Git's local text
  // checks, but don't send the contents or rename guesses in a handoff.
  handoff(paths, reads, expectedSnapshot) {
    return this.#scan(async (source) => {
      this.#expect(expectedSnapshot)
      const unique = [...new Set(paths)]
      const previous = Object.fromEntries(
        unique.filter((path) => Object.hasOwn(reads, path)).map((path) => [path, reads[path]]),
      )
      const { changes, truncated } = await this.#affected(source, [{ reads: previous }], unique.length)
      const changed = new Map(changes.map((row) => [row.path, row]))
      const files = await this.#files(source, source.head)
      const { refs } = await inspectReferences(this.#dir(source), files, unique, [])
      const references = refs.map(({ path, state }) => {
        if (state !== 'present') return { path, state }
        if (!Object.hasOwn(previous, path)) return { path, state: 'unread' }
        if (!this.#known(source, previous[path]) || truncated) return { path, state: 'unchecked' }
        const change = changed.get(path)
        if (change?.linkedPaths)
          return {
            path,
            state: 'review',
            linkedPaths: change.linkedPaths,
            ...(change.linksUnchecked ? { linksUnchecked: true } : {}),
          }
        if (change?.linksUnchecked) return { path, state: 'unchecked', linksUnchecked: true }
        return { path, state: change ? 'changed' : 'current' }
      })
      return { changes, references }
    })
  }

  activity(agents = []) {
    return this.#scan(async (source) => {
      const history = this.#db
        .prepare('SELECT id,base,head,at,summary FROM sync_history WHERE source=? ORDER BY id DESC LIMIT 40')
        .all(source.id)
      const readers = agents
        .filter((a) => !a.sample)
        .map((a) => ({
          id: a.id,
          name: a.name,
          reads: a.readsBySource?.[source.id] || a.reads || {},
        }))
      const { changes: outdated, truncated } = await this.#affected(source, readers, 200)
      return { history, outdated, truncated, older: this.#historyCount > history.length }
    })
  }

  #confirmedVersions(source, base, head) {
    if (!this.#known(source, base) || !this.#known(source, head))
      throw new Error('只能比较本仓库已同步的发布版本')
  }

  changes(base, head, offset) {
    return this.#scan((source) => {
      this.#confirmedVersions(source, base, head)
      return changedPaths(this.#dir(source), base, head, offset)
    })
  }

  diff(path, base, head) {
    return this.#scan((source) => {
      this.#confirmedVersions(source, base, head)
      return inspectDiff(this.#dir(source), base, head, path)
    })
  }

  reapply(id) {
    return this.#with((source) => reapplyProposal(this.#dir(source), this.#find(id), source.head))
  }

  // Private provenance is separate from the Git tree and proposal listings.
  question(id) {
    const row = this.#db
      .prepare('SELECT question AS id, stamp FROM proposal_questions WHERE proposal=?')
      .get(id)
    return row && { ...row }
  }

  propose({
    sourceId,
    path,
    content,
    base,
    author = 'Agent',
    note = '',
    createOnly = false,
    expectedSnapshot,
    question,
    checkQuestion,
    reapplyFrom,
    reviseFrom,
  } = {}) {
    return this.#with(async (source) => {
      this.#expect(expectedSnapshot)
      // Separate branches and forks may point at exactly the same commit.
      // Check the editor's source inside the queue, after any reconfiguration.
      if (sourceId !== undefined && sourceId !== source.id)
        throw new Error('仓库或发布分支已切换，请确认提议的目标仓库')
      filePath(path)
      if (typeof content !== 'string' || !content.isWellFormed())
        throw new Error('请提供完整的 UTF-8 文件内容')
      if (typeof note !== 'string' || note.length > 4000 || typeof author !== 'string' || author.length > 200)
        throw new Error('请缩短提交人或说明')
      text(Buffer.from(content))
      if (base !== source.head) throw new Error(stale)
      const dir = this.#dir(source)
      const files = await this.#files(source, base)
      const current = files.get(path)
      if (createOnly && current)
        throw new Error('该路径已有文件。请换一个文件名，或打开已有文件后选择「提议修改」。')
      ensureEditable(files, path)
      if (current && content === (await readBlob(dir, current))) throw new Error('相对已发布文件没有变化')
      if (reapplyFrom && question) throw new Error('请保留原提议的讨论来源')
      // Keep immutable review targets. A replacement has its own branch and is
      // based directly on the published tree, never on the discarded draft.
      const earlier = reviseFrom && this.#find(reviseFrom.id)
      if (earlier) {
        if (
          earlier.status !== 'pending' ||
          earlier.revision !== reviseFrom.revision ||
          earlier.base !== base ||
          earlier.path !== path ||
          sourceId !== source.id
        )
          throw new Error('原提议已变化，请重新打开审核页')
        if (!question || this.question(earlier.id)?.id !== question.id) throw new Error('修订必须保留原问题')
        const original = (await this.#files(source, earlier.revision)).get(path)
        if (content === (await readBlob(dir, original))) throw new Error('修订内容没有变化')
      }
      const origin = reapplyFrom ? this.question(this.#find(reapplyFrom).id) : question
      const id = randomUUID()
      const { revision, object } = await draft(dir, path, content, current?.mode || '100644', base, id)
      const now = Date.now()
      try {
        if (question) checkQuestion(question)
        this.#db.exec('BEGIN IMMEDIATE')
        this.#db
          .prepare(
            `INSERT INTO proposals
        (id,source,path,author,note,status,base,revision,object,branch,createdAt,updatedAt)
        VALUES (?,?,?,?,?,'pending',?,?,?,?,?,?)`,
          )
          .run(id, source.id, path, author, note, base, revision, object, 'team/proposal/' + id, now, now)
        if (origin)
          this.#db
            .prepare('INSERT INTO proposal_questions(proposal,question,stamp) VALUES(?,?,?)')
            .run(id, origin.id, origin.stamp)
        if (earlier) {
          const result = this.#db
            .prepare(
              "UPDATE proposals SET status='superseded',updatedAt=? WHERE id=? AND revision=? AND status='pending'",
            )
            .run(now, earlier.id, earlier.revision)
          if (result.changes !== 1) throw new Error('原提议已变化，请重新打开审核页')
          this.#db.prepare('INSERT INTO proposal_revisions(earlier,later) VALUES(?,?)').run(earlier.id, id)
        }
        this.#db.exec('COMMIT')
      } catch (error) {
        if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
        await git(dir, ['update-ref', '-d', 'refs/local-proposals/' + id, revision]).catch(() => {})
        throw error
      }
      return this.#find(id)
    })
  }

  review(id) {
    return this.#with(async (source) => {
      const proposal = this.#find(id)
      const { path, base, revision } = proposal
      const dir = this.#dir(source)
      const beforeEntry = (await this.#files(source, base)).get(path)
      const before = beforeEntry ? await readBlob(dir, beforeEntry) : ''
      const after = await readBlob(dir, (await this.#files(source, revision)).get(path))
      const compare = (from) =>
        git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--text', from, revision])
      const diff = await compare(base)
      // The destination belongs to this local review, never to the shared project or agent metadata.
      const target = this.#db.prepare('SELECT remote FROM proposal_targets WHERE proposal=?').get(id)
      const question = this.question(id)
      const previous = this.#db.prepare('SELECT earlier FROM proposal_revisions WHERE later=?').get(id)
      const next = this.#db.prepare('SELECT later FROM proposal_revisions WHERE earlier=?').get(id)
      return {
        ...proposal,
        before,
        after,
        diff: diff.toString(),
        ...(target && { fork: target.remote }),
        ...(question && { question, newFile: !beforeEntry, sourceId: source.id }),
        ...(previous && {
          previous: previous.earlier,
          revisionDiff: (await compare(this.#find(previous.earlier).revision)).toString(),
        }),
        ...(next && { next: next.later }),
      }
    })
  }

  approve(id, base, revision, fork, checkQuestion) {
    return this.#with(async (source) => {
      const item = this.#find(id)
      if (base !== item.base || revision !== item.revision) throw new Error('审核版本不匹配，请重新查看差异')
      if (item.status === 'stale') throw new Error(stale)
      if (item.status !== 'pending') throw new Error('该提议已经处理')
      const question = this.question(id)
      if (question) checkQuestion(question)
      const remote = fork === undefined ? source.remote : await remoteName(fork)
      if (fork !== undefined && remote === source.remote)
        throw new Error('Fork 和项目仓库相同。请改用项目仓库或更换地址。')
      const dir = this.#dir(source)
      const ref = 'refs/heads/team/proposal/' + item.id
      if (item.branch !== ref.slice(11) || item.branch === source.branch) throw new Error('目标分支异常')
      const existing = await git(dir, ['ls-remote', '--heads', '--', remote, ref], { remote })
      if (existing.length && existing.toString().split('\t')[0] !== item.revision)
        throw new Error('同名提议分支已存在，不能覆盖')
      await this.#refresh(source)
      if (this.#source.head !== base) throw new Error(stale)
      if (fork !== undefined) {
        // Do not push unpublished upstream history to an arbitrary or outdated repository.
        // The checked base must already be a branch tip on the chosen destination.
        const heads = await git(dir, ['ls-remote', '--heads', '--', remote], { remote })
        if (
          !heads
            .toString()
            .split('\n')
            .some((line) => line.startsWith(base + '\trefs/heads/'))
        )
          throw new Error('Fork 没有分支指向本次审核的基线。请核对仓库地址，先将上游分支同步到 Fork 后重试。')
      }
      if (!existing.length) {
        // The network checks above may have overlapped a new reply.
        if (question) checkQuestion(question)
        await git(
          dir,
          ['push', '--quiet', '--recurse-submodules=no', '--', remote, item.revision + ':' + ref],
          { remote },
        )
      }
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        if (fork !== undefined)
          this.#db.prepare('INSERT INTO proposal_targets(proposal, remote) VALUES (?,?)').run(item.id, remote)
        this.#db
          .prepare("UPDATE proposals SET status='pushed', updatedAt=? WHERE id=?")
          .run(Date.now(), item.id)
        this.#db.exec('COMMIT')
      } catch (error) {
        this.#db.exec('ROLLBACK')
        throw error
      }
      return this.#find(item.id)
    })
  }

  reject(id) {
    return this.#with(() => {
      const item = this.#find(id)
      if (!['pending', 'stale'].includes(item.status)) throw new Error('该提议已经处理')
      this.#db
        .prepare("UPDATE proposals SET status='rejected', updatedAt=? WHERE id=?")
        .run(Date.now(), item.id)
      return this.#find(item.id)
    })
  }
}
