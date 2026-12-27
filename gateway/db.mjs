import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

export function deliveryStatus(s) {
  if (s.queued) return 'queued'
  if (s.delivered) return 'delivered'
  if (s.read) return 'read'
  return s.cancelled ? 'cancelled' : 'delivered'
}

// Earlier gateways allowed a queued follow-up to outlive its cancelled
// parent. Keep these rows and all late receipts, but never dispatch a reply
// to a recipient who cannot receive the original discussion.
const parentStopped = `EXISTS (SELECT 1 FROM deliveries root
  WHERE root.project=d.project AND root.id=json_extract(m.data,'$.parentId')
    AND root.target=d.target AND root.state='cancelled')`

// The first non-cancelled reply addressed back to the author answers an
// ask. A follow-up in the other direction belongs to the same thread only.
// Unary + strips the TEXT affinity of id without changing its value. SQLite
// can then probe both columns of the JSON expression index, not scan every
// message in a project once per question.
export function answerSQL(alias = 'm', latest = false) {
  if (!/^[a-zA-Z_]\w*$/.test(alias)) throw Error('无效的查询别名')
  return `(SELECT r.rowid FROM messages r INDEXED BY message_thread
    JOIN deliveries rd ON rd.project=r.project AND rd.id=r.id
      AND rd.target=json_extract(${alias}.data,'$.from')
    WHERE r.project=${alias}.project AND json_extract(r.data,'$.parentId')=+${alias}.id
      AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.spaceId')=json_extract(${alias}.data,'$.spaceId')
      AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND rd.state!='cancelled'
    ORDER BY r.rowid ${latest ? 'DESC' : 'ASC'} LIMIT 1)`
}

// Both automatic delivery paths use this predicate with messages aliased m.
// Ownership affects prompts only. Explicit inbox reads keep the original record.
export const remindableAsk = `(json_extract(m.data,'$.kind')='ask'
  AND json_extract(m.data,'$.ownerHelp') IS NULL
  AND (json_extract(m.data,'$.acceptedBy') IS NULL OR
       json_extract(m.data,'$.acceptedBy')=json_extract(m.data,'$.to'))
  AND ${answerSQL('m')} IS NULL)`

// Return only answer metadata, never the contents of another actor's reply.
const answerFields = (alias) => `CASE WHEN json_extract(${alias}.data,'$.kind')='ask' THEN
  (SELECT json_patch(json_object('answerId',a.id,'answeredAt',json_extract(a.data,'$.createdAt'),
    'answeredBy',json_extract(a.data,'$.from')),
    CASE WHEN z.id!=a.id THEN json_object('latestAnswerId',z.id,'latestAnsweredAt',json_extract(z.data,'$.createdAt'),
      'latestAnsweredBy',json_extract(z.data,'$.from')) ELSE '{}' END)
    FROM messages a JOIN messages z ON z.rowid=${answerSQL(alias, true)}
    WHERE a.rowid=${answerSQL(alias)})
  END AS answer`

// An Agent's view is narrower than the operator's. Match the original
// delivery and today's peer/space grants *before* counting or sampling. An
// offline peer remains valid; a withdrawn or sample address does not.
function peerScope(peers, spaces) {
  const allowed = new Set(spaces)
  return JSON.stringify(
    peers
      .filter((a) => !a.sample)
      .flatMap((a) => a.spaceIds.filter((id) => allowed.has(id)).map((id) => [id, a.id])),
  )
}
// Every item, including replies, needs its own delivery. A later join or a
// different identity on this machine never grants access to older threads.
const visibleUpdate = (alias) => `
  ${alias}.project=$pid AND json_extract(${alias}.data,'$.spaceId')=$space
  AND json_extract(${alias}.data,'$.to')='*'
  AND json_extract(${alias}.data,'$.status') IS NOT 'cancelled'
  AND (json_extract(${alias}.data,'$.from')=$self OR (
    ($scope IS NULL OR json_extract(${alias}.data,'$.from') IN (SELECT json_extract(value,'$[1]') FROM json_each($scope)))
    AND EXISTS (SELECT 1 FROM deliveries d WHERE d.project=${alias}.project AND d.id=${alias}.id
      AND d.target=$self AND d.state IN ('delivered','read'))))`
const updateScope = (pid, space, self, peers) => ({
  pid,
  space,
  self,
  scope: peers
    ? peerScope(
        peers.filter((p) => !p.removed),
        [space],
      )
    : null,
})
const updateFields = (alias) => `${alias}.id,json_extract(${alias}.data,'$.from') AS "from",
  json_extract(${alias}.data,'$.createdAt') AS createdAt,json_extract(${alias}.data,'$.body') AS body`
// Search only the envelope. File contents stay out of previews and remain
// accessible through the separate recipient-checked attachment read.
const messageHit = (alias, term = '?') => `(
  instr(fold_case(json_extract(${alias}.data,'$.body')),${term})>0 OR
  instr(fold_case(json_extract(${alias}.data,'$.attachment.name')),${term})>0)`
const unanswered = `
  FROM messages q JOIN deliveries d ON d.project=q.project AND d.id=q.id
    AND d.target=json_extract(q.data,'$.to')
  WHERE q.project=$pid AND json_extract(q.data,'$.kind')='ask'
    AND json_extract(q.data,'$.status') IS NOT 'cancelled'
    AND ((d.target=$self AND d.state IN ('delivered','read')) OR
      (json_extract(q.data,'$.from')=$self AND d.state IN ('queued','delivered','read')))
    AND ($scope IS NULL OR (json_extract(q.data,'$.spaceId'),
      CASE WHEN d.target=$self THEN json_extract(q.data,'$.from') ELSE d.target END)
      IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each($scope)))
    AND ${answerSQL('q')} IS NULL`

// Only messages explicitly sent through Kude enter this database.
// Host transcripts, system prompts and tool logs never cross this boundary.
export class Store {
  constructor(dir, vault) {
    this.vault = vault
    const db = (this.db = new DatabaseSync(join(dir, 'workspace.sqlite')))
    db.function('fold_case', { deterministic: true }, (value) =>
      typeof value === 'string' ? value.toLowerCase() : '',
    )
    try {
      db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=3000;
      -- Commit the schema as a unit, with one durable sync on a new profile.
      BEGIN;
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_hosts (project TEXT NOT NULL, url TEXT NOT NULL, credential TEXT NOT NULL, PRIMARY KEY(project,url));
      CREATE TABLE IF NOT EXISTS pending_enrollments (fingerprint TEXT PRIMARY KEY, project TEXT NOT NULL, credential TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ui_preferences (scope TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (project TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(project,id));
      CREATE TABLE IF NOT EXISTS deliveries (
        project TEXT, id TEXT, target TEXT, state TEXT, PRIMARY KEY(project,id,target)
      );
      CREATE INDEX IF NOT EXISTS by_target ON deliveries(project,target,state);
      CREATE INDEX IF NOT EXISTS by_state ON deliveries(project,state);
      CREATE INDEX IF NOT EXISTS message_order ON messages(project);
      CREATE INDEX IF NOT EXISTS message_space ON messages(project,json_extract(data,'$.spaceId'));
      CREATE INDEX IF NOT EXISTS message_thread ON messages(project,json_extract(data,'$.parentId'));
      CREATE INDEX IF NOT EXISTS message_action ON messages(project,json_extract(data,'$.kind'),json_extract(data,'$.to'));

      -- Side tables deliberately preserve the v0.1 messages & deliveries formats.
      -- An operator or MCP client can lose the response after COMMIT. Keep
      -- request identity local, separate from message bodies and relay frames.
      CREATE TABLE IF NOT EXISTS send_requests (
        project TEXT, sender TEXT, keyHash TEXT, id TEXT NOT NULL,
        PRIMARY KEY(project,sender,keyHash)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS tool_reads(project TEXT,actor TEXT,at INTEGER,source TEXT,path TEXT,version TEXT,message TEXT,space TEXT);
      CREATE INDEX IF NOT EXISTS actor_reads ON tool_reads(project,actor,at);
      CREATE TABLE IF NOT EXISTS message_files(project TEXT,id TEXT,content TEXT NOT NULL,PRIMARY KEY(project,id));
      CREATE TABLE IF NOT EXISTS delivery_meta (
        project TEXT, id TEXT, target TEXT, binding TEXT,
        attempts INTEGER DEFAULT 0, lastAttemptAt INTEGER DEFAULT 0,
        nextAttemptAt INTEGER DEFAULT 0, updatedAt INTEGER,
        PRIMARY KEY(project,id,target)
      );
      CREATE TABLE IF NOT EXISTS audiences (
        project TEXT, id TEXT, addresses TEXT, PRIMARY KEY(project,id)
      );
      CREATE TABLE IF NOT EXISTS receipt_queue (
        project TEXT, id TEXT, source TEXT, target TEXT, space TEXT, wantsConfirm INTEGER,
        isRead INTEGER, attempts INTEGER DEFAULT 0, nextAt INTEGER DEFAULT 0,
        PRIMARY KEY(project,id,source)
      );
      CREATE INDEX IF NOT EXISTS ack_due ON receipt_queue(project,nextAt);
      -- Receipt of a particular tool result is distinct from marking a
      -- discussion read. No incoming text or host session IDs belong here.
      CREATE TABLE IF NOT EXISTS native_fetches (
        project TEXT, target TEXT, id TEXT, PRIMARY KEY(project,target,id)
      ) WITHOUT ROWID;
      -- Local tool returns only. Do not change the read receipt or suppress
      -- later native reminders when an independent bridge lists its inbox.
      CREATE TABLE IF NOT EXISTS session_fetches (
        project TEXT, id TEXT, target TEXT, fetchedAt INTEGER NOT NULL,
        PRIMARY KEY(project,id,target)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS owner_notes (
        project TEXT, id TEXT, note TEXT NOT NULL, PRIMARY KEY(project,id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS answer_drafts (
        project TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(project,id)
      ) WITHOUT ROWID;
      COMMIT;
      `)
    } catch (error) {
      // Closing a connection rolls back any open schema transaction.
      db.close()
      throw error
    }
  }

  // Keep private reasoning out of the message, receipt and MCP serializers.
  refer(pid, q, ownerHelp, note) {
    this.replace(pid, { ...q, ownerHelp })
    if (note) this.db.prepare('INSERT INTO owner_notes(project,id,note) VALUES (?,?,?)').run(pid, q.id, note)
  }
  ownerNotes(pid, ids) {
    if (!ids.length) return new Map()
    return new Map(
      this.db
        .prepare('SELECT id,note FROM owner_notes WHERE project=? AND id IN (SELECT value FROM json_each(?))')
        .all(pid, JSON.stringify(ids))
        .map(({ id, note }) => [id, note]),
    )
  }
  // Suggestions are local to the receiving desktop. Never merge them into
  // the stored message, even when the question is handed to its owner.
  saveAnswerDraft(pid, id, draft) {
    this.db.prepare('INSERT INTO answer_drafts VALUES(?,?,?)').run(pid, id, JSON.stringify(draft))
  }
  answerDrafts(pid, ids) {
    if (!ids.length) return new Map()
    return new Map(
      this.db
        .prepare(
          'SELECT id,data FROM answer_drafts WHERE project=? AND id IN (SELECT value FROM json_each(?))',
        )
        .all(pid, JSON.stringify(ids))
        .map((r) => [r.id, JSON.parse(r.data)]),
    )
  }
  dropAnswerDraft(pid, id) {
    return this.db.prepare('DELETE FROM answer_drafts WHERE project=? AND id=?').run(pid, id).changes
  }
  // These preferences stay on the device and are never part of a relay or MCP payload.
  ui(scope) {
    const row = this.db.prepare('SELECT data FROM ui_preferences WHERE scope=?').get(scope)
    return row ? JSON.parse(row.data) : {}
  }
  updateUI(scope, patch) {
    const prefs = { ...this.ui(scope), ...patch }
    this.db
      .prepare('INSERT INTO ui_preferences VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET data=excluded.data')
      .run(scope, JSON.stringify(prefs))
    return prefs
  }

  // Seal each new credential once. Synchronous SQLite transactions never wait on OS key storage.
  protectedValues = new Map()
  openProtected(value) {
    return this.vault.open(this.vault.migrate && value.dpapi != null ? value.dpapi : value.sealed)
  }
  pendingHostAddress(project) {
    return this.db
      .prepare('SELECT url FROM pending_hosts WHERE project=? ORDER BY rowid DESC LIMIT 1')
      .get(project)?.url
  }
  async hostCredential(project, url, generate) {
    const row = this.db
      .prepare('SELECT credential FROM pending_hosts WHERE project=? AND url=?')
      .get(project, url)
    if (row) {
      const value = JSON.parse(row.credential)
      if (typeof value !== 'string' && !this.vault) throw Error('请使用原桌面账号恢复管理员身份')
      const token = typeof value === 'string' ? value : await this.openProtected(value)
      if (typeof value !== 'string') this.protectedValues.set(token, value)
      await this.protect(token)
      return { token, resuming: true }
    }
    const token = await this.protect(generate())
    const value = this.vault ? this.protectedValues.get(token) : token
    this.db.prepare('INSERT INTO pending_hosts VALUES(?,?,?)').run(project, url, JSON.stringify(value))
    return { token, resuming: false }
  }
  forgetHost(project, url, unusedToken) {
    this.db.prepare('DELETE FROM pending_hosts WHERE project=? AND url=?').run(project, url)
    if (unusedToken) this.protectedValues.delete(unusedToken)
  }
  async pendingEnrollment(fingerprint) {
    this.db.prepare('DELETE FROM pending_enrollments WHERE expires <= ?').run(Date.now())
    const row = this.db
      .prepare('SELECT project,credential FROM pending_enrollments WHERE fingerprint=?')
      .get(fingerprint)
    if (!row) return null
    const value = JSON.parse(row.credential)
    if (typeof value !== 'string' && !this.vault) throw Error('请使用原桌面账号恢复入组')
    const memberToken = typeof value === 'string' ? value : await this.openProtected(value)
    return { projectId: row.project, memberToken }
  }
  async prepareEnrollment(fingerprint, projectId, token) {
    const value = this.vault ? { sealed: await this.vault.seal(token) } : token
    this.db
      .prepare('INSERT OR REPLACE INTO pending_enrollments VALUES(?,?,?,?)')
      .run(fingerprint, projectId, JSON.stringify(value), Date.now() + 86400000)
  }
  finishEnrollment(fingerprint) {
    this.db.prepare('DELETE FROM pending_enrollments WHERE fingerprint=?').run(fingerprint)
  }
  async protect(value) {
    if (this.vault && !this.protectedValues.has(value)) {
      this.protectedValues.set(value, { sealed: await this.vault.seal(value) })
    }
    return value
  }
  save(project) {
    const encoded = (value) => {
      if (!this.vault || !value) return value
      const sealed = this.protectedValues.get(value)
      if (!sealed) throw Error('无法保存未经系统保护的接入密钥')
      return sealed
    }
    const data = JSON.stringify({
      ...project,
      credentials: project.credentials && {
        ...project.credentials,
        token: encoded(project.credentials.token),
      },
      agents: project.agents.map((a) => ({ ...a, key: encoded(a.key) })),
    })
    this.db
      .prepare('INSERT INTO projects VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(project.id, data)
  }
  async projects() {
    const decode = async (value) => {
      if (!value) return value
      if (typeof value === 'string') return this.protect(value)
      if (!this.vault || !value.sealed) throw Error('此配置由桌面系统凭据保护，请使用原桌面账号打开。')
      const key = await this.openProtected(value)
      this.protectedValues.set(key, value)
      return key
    }
    const projects = this.db
      .prepare('SELECT data FROM projects ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(row.data))
    for (const p of projects) {
      if (p.credentials) p.credentials.token = await decode(p.credentials.token)
      for (const a of p.agents) if (a.key) a.key = await decode(a.key)
    }
    return projects
  }
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
  noteRead(pid, actor, { source = null, path, version, message = null, space = null }) {
    this.tx(() => {
      this.db
        .prepare('INSERT INTO tool_reads VALUES(?,?,?,?,?,?,?,?)')
        .run(pid, actor, Date.now(), source, path, version, message, space)
      this.db
        .prepare(
          'DELETE FROM tool_reads WHERE rowid IN (SELECT rowid FROM tool_reads WHERE project=? AND actor=? ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 100)',
        )
        .run(pid, actor)
    })
  }
  activity(pid, actor, spaces, source) {
    const scope = JSON.stringify(spaces)
    const reads = this.db
      .prepare(
        `SELECT path,version,message,space,at FROM tool_reads WHERE project=? AND actor=? AND
     ((message IS NULL AND source=?) OR (message IS NOT NULL AND space IN (SELECT value FROM json_each(?))))
     ORDER BY at DESC,rowid DESC LIMIT 100`,
      )
      .all(pid, actor, source ?? null, scope)
    const sent = this.db
      .prepare(
        `SELECT data FROM messages WHERE project=? AND json_extract(data,'$.from')=? AND
      json_extract(data,'$.spaceId') IN (SELECT value FROM json_each(?))
      ORDER BY rowid DESC LIMIT 100`,
      )
      .all(pid, actor, scope)
      .map(({ data }) => {
        const { id, kind, to, spaceId, createdAt, mentions, body } = JSON.parse(data)
        return {
          message: id,
          kind,
          to,
          space: spaceId,
          at: createdAt,
          mentions,
          excerpt: Array.from(body || '')
            .slice(0, 96)
            .join('')
            .replace(/\s+/g, ' '),
        }
      })
    return [...reads, ...sent].sort((a, b) => b.at - a.at)
  }
  // Desktop-only, on demand. Read events are already capped per session.
  // A repository read has no question or space attribution. Only an actual
  // attachment read can be tied to its original message and author.
  collaborationReads(pid, scope, source) {
    if (!scope.length) return []
    return this.db
      .prepare(
        `SELECT r.rowid AS seq,r.actor,r.path,r.version,r.at,r.message,r.space,
          json_extract(m.data,'$.from') AS sender,json_extract(m.data,'$.parentId') AS parent
        FROM json_each(?) a CROSS JOIN tool_reads r ON r.project=? AND r.actor=json_extract(a.value,'$.id')
        LEFT JOIN messages m ON r.message=m.id AND m.project=r.project
        WHERE (r.message IS NULL AND r.source=?) OR
          (r.message IS NOT NULL AND r.space=json_extract(m.data,'$.spaceId')
           AND r.space IN (SELECT value FROM json_each(a.value,'$.spaces')))
        ORDER BY r.at DESC,r.rowid DESC LIMIT 100`,
      )
      .all(JSON.stringify(scope), pid, source ?? null)
  }
  fileText(pid, id) {
    return this.db.prepare('SELECT content FROM message_files WHERE project=? AND id=?').get(pid, id)?.content
  }
  put(pid, m, content) {
    if (m.attachment) this.db.prepare('INSERT INTO message_files VALUES(?,?,?)').run(pid, m.id, content)
    this.db.prepare('INSERT INTO messages VALUES(?,?,?)').run(pid, m.id, JSON.stringify(m))
  }
  sentRequest(pid, sender, hash) {
    return this.db
      .prepare('SELECT id FROM send_requests WHERE project=? AND sender=? AND keyHash=?')
      .get(pid, sender, hash)?.id
  }
  rememberRequest(pid, sender, hash, id) {
    this.db.prepare('INSERT INTO send_requests VALUES(?,?,?,?)').run(pid, sender, hash, id)
  }
  replace(pid, m) {
    this.db.prepare('UPDATE messages SET data=? WHERE project=? AND id=?').run(JSON.stringify(m), pid, m.id)
  }
  get(pid, id) {
    const row = this.db.prepare('SELECT data FROM messages WHERE project=? AND id=?').get(pid, id)
    return row && JSON.parse(row.data)
  }
  answer(pid, id) {
    const row = this.db
      .prepare(`SELECT ${answerFields('m')} FROM messages m WHERE project=? AND id=?`)
      .get(pid, id)
    return row?.answer ? JSON.parse(row.answer) : null
  }
  deliver(pid, id, to, state, binding = {}) {
    const inserted = this.db
      .prepare('INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?)')
      .run(pid, id, to, state)
    if (inserted.changes) {
      this.db
        .prepare('INSERT INTO delivery_meta(project,id,target,binding,updatedAt) VALUES(?,?,?,?,?)')
        .run(pid, id, to, JSON.stringify(binding), Date.now())
    }
  }
  delivery(pid, id, to) {
    return this.db
      .prepare('SELECT state FROM deliveries WHERE project=? AND id=? AND target=?')
      .get(pid, id, to)?.state
  }
  mark(pid, id, to, state) {
    const change = this.db
      .prepare(
        "UPDATE deliveries SET state=? WHERE project=? AND id=? AND target=? AND state!='read' AND state!=?",
      )
      .run(state, pid, id, to, state)
    if (change.changes)
      this.db
        .prepare(
          `UPDATE delivery_meta SET updatedAt=?,nextAttemptAt=0
      WHERE project=? AND id=? AND target=?`,
        )
        .run(Date.now(), pid, id, to)
  }
  setAudience(pid, id, addresses) {
    this.db.prepare('INSERT INTO audiences VALUES(?,?,?)').run(pid, id, JSON.stringify(addresses))
  }
  audience(pid, id) {
    const row = this.db.prepare('SELECT addresses FROM audiences WHERE project=? AND id=?').get(pid, id)
    return row && JSON.parse(row.addresses)
  }
  recipients(pid, id, target = null) {
    return this.db
      .prepare(
        `SELECT d.target,d.state,m.attempts,m.lastAttemptAt,m.nextAttemptAt,m.updatedAt,m.binding
      FROM deliveries d LEFT JOIN delivery_meta m USING(project,id,target)
      WHERE d.project=? AND d.id=? AND (? IS NULL OR d.target=?) ORDER BY d.rowid`,
      )
      .all(pid, id, target, target)
      .map(({ binding, ...rest }) => ({ ...rest, binding: JSON.parse(binding || '{}') }))
  }
  pendingFollowUps(pid, parent, from = null) {
    const result = new Map()
    // Probe deliveries by (project,id) for each reply. Unary + prevents the
    // planner from rescanning the entire project's queued state for every row.
    const rows = this.db.prepare(`
      SELECT d.target, d.id FROM messages m INDEXED BY message_thread
      JOIN deliveries d USING(project,id)
      WHERE m.project=? AND json_extract(m.data,'$.parentId')=? AND +d.state='queued'
        AND (? IS NULL OR json_extract(m.data,'$.from')=?)
      ORDER BY m.rowid`)
    for (const { target, id } of rows.iterate(pid, parent, from, from)) {
      const prior = result.get(target)
      if (prior) prior.count++
      else result.set(target, { id, count: 1 })
    }
    return result
  }
  hasPendingFollowUp(pid, parent, target, from = null) {
    // Acknowledging one peer should not materialize every other recipient's
    // backlog. Only this recipient's next reply can have just become eligible.
    return !!this.db
      .prepare(
        `SELECT 1 FROM messages m INDEXED BY message_thread
        JOIN deliveries d USING(project,id)
        WHERE m.project=? AND json_extract(m.data,'$.parentId')=?
          AND d.target=? AND d.state='queued' AND (? IS NULL OR json_extract(m.data,'$.from')=?)
        LIMIT 1`,
      )
      .get(pid, parent, target, from, from)
  }
  pending(pid, routes, now = Date.now(), limit = 28) {
    // Filter inaccessible/offline addresses before LIMIT. A long offline queue
    // cannot block other targets, including those at the end of the same post.
    // The receiving database orders answers by arrival, not sender clocks.
    // A retry's backoff must never let a correction overtake an older answer.
    // Order private answers (including a human taking over) together. In a
    // public thread different speakers and different recipients are independent.
    return this.db
      .prepare(
        `
      WITH routes AS MATERIALIZED (
        SELECT json_extract(r.value,'$[0]') AS endpoint,
               json_extract(r.value,'$[1]') AS space,
               json_extract(r.value,'$[2]') AS member
        FROM json_each(?) r
      )
      SELECT d.id,d.target,m.data,coalesce(t.attempts,0) AS attempts
      FROM deliveries d JOIN messages m USING(project,id)
      LEFT JOIN delivery_meta t USING(project,id,target)
      LEFT JOIN deliveries parent ON parent.project=d.project AND parent.target=d.target
        AND parent.id=json_extract(m.data,'$.parentId')
      JOIN routes peer ON d.target=peer.endpoint AND peer.space=json_extract(m.data,'$.spaceId')
        AND peer.member IS NOT NULL
      JOIN routes sender ON sender.endpoint=json_extract(m.data,'$.from') AND sender.space=peer.space
        AND sender.member IS NULL
      WHERE d.project=? AND d.state='queued'
        AND (parent.state IS NULL OR parent.state IN ('delivered','read'))
        AND (json_extract(m.data,'$.parentId') IS NULL OR (m.rowid,d.target) IN (
          SELECT min(reply.rowid), q.target
          FROM deliveries q INDEXED BY by_state JOIN messages reply USING(project,id)
          WHERE q.project=? AND q.state='queued' AND json_extract(reply.data,'$.parentId') IS NOT NULL
          GROUP BY q.target, json_extract(reply.data,'$.parentId'),
            CASE WHEN json_extract(reply.data,'$.to')='*' THEN json_extract(reply.data,'$.from') END
        ))
        AND (json_extract(t.binding,'$.memberId') IS NULL OR peer.member=json_extract(t.binding,'$.memberId'))
        AND (coalesce(t.nextAttemptAt,0)<=? OR t.nextAttemptAt>?)
      ORDER BY CASE WHEN t.nextAttemptAt=-1 THEN 0 ELSE 1 END,
        coalesce(nullif(t.lastAttemptAt,0),t.updatedAt,0),d.rowid LIMIT ?`,
      )
      .all(JSON.stringify(routes), pid, pid, now, now + 125000, limit)
  }
  attempted(pid, id, target, attempts, now, due) {
    this.db
      .prepare(
        `INSERT INTO delivery_meta(project,id,target,attempts,lastAttemptAt,nextAttemptAt,updatedAt)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,id,target) DO UPDATE SET
      attempts=excluded.attempts,lastAttemptAt=excluded.lastAttemptAt,
      nextAttemptAt=excluded.nextAttemptAt,updatedAt=excluded.updatedAt`,
      )
      .run(pid, id, target, attempts, now, due, now)
  }
  expedite(pid, id, target) {
    // -1 marks explicit retries until an actual send. Normal reconnects wake
    // rows at zero. Rate limits and per-thread ordering still apply to both.
    this.db
      .prepare(`UPDATE delivery_meta SET nextAttemptAt=-1 WHERE project=? AND id=? AND target=?`)
      .run(pid, id, target)
  }
  wakeTargets(pid, ids) {
    if (!ids.length) return
    const active = JSON.stringify(ids)
    this.db
      .prepare(
        `UPDATE delivery_meta SET nextAttemptAt=0 WHERE project=? AND nextAttemptAt>0
      AND target IN (SELECT value FROM json_each(?))`,
      )
      .run(pid, active)
    this.db
      .prepare(
        `UPDATE receipt_queue SET nextAt=0 WHERE project=? AND nextAt>0
      AND target IN (SELECT value FROM json_each(?))`,
      )
      .run(pid, active)
  }
  pruneReceipts(pid, roster) {
    // A directory snapshot is authoritative about membership even for offline
    // devices. Keep receipts for every still-enrolled offline address.
    if (!this.db.prepare('SELECT 1 FROM receipt_queue WHERE project=? LIMIT 1').get(pid)) return
    const grants = roster.filter((a) => !a.sample).flatMap((a) => a.spaceIds.map((space) => [a.id, space]))
    this.db
      .prepare(
        `WITH current AS MATERIALIZED (
      SELECT json_extract(value,'$[0]') AS endpoint, json_extract(value,'$[1]') AS channel FROM json_each(?)
    )
    DELETE FROM receipt_queue WHERE project=? AND (
      NOT EXISTS (SELECT 1 FROM current WHERE endpoint=target AND channel=space)
      OR NOT EXISTS (SELECT 1 FROM current WHERE endpoint=source AND channel=space)
    )`,
      )
      .run(JSON.stringify(grants), pid)
  }
  enqueueReceipt(pid, id, from, to, spaceId, read, wantsConfirm) {
    this.db
      .prepare(
        `INSERT INTO receipt_queue(project,id,source,target,space,isRead,wantsConfirm)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(project,id,source) DO UPDATE SET
      isRead=max(isRead,excluded.isRead),wantsConfirm=max(wantsConfirm,excluded.wantsConfirm),
      attempts=0,nextAt=0`,
      )
      .run(pid, id, from, to, spaceId, Number(read), Number(!!wantsConfirm))
  }
  receipts(pid, routes, now, limit) {
    return this.db
      .prepare(
        `WITH routes AS MATERIALIZED (
        SELECT json_extract(r.value,'$[0]') AS endpoint,json_extract(r.value,'$[1]') AS channel
        FROM json_each(?) r)
      SELECT q.*, json_extract(m.data,'$.acceptedBy') AS acceptedBy FROM receipt_queue q
      JOIN messages m ON m.project=q.project AND m.id=q.id
      JOIN routes recipient ON q.target=recipient.endpoint AND q.space=recipient.channel
      JOIN routes sender ON q.source=sender.endpoint AND q.space=sender.channel
      WHERE q.project=? AND (nextAt<=? OR nextAt>?) ORDER BY nextAt,q.rowid LIMIT ?`,
      )
      .all(JSON.stringify(routes), pid, now, now + 125000, limit)
  }
  receiptAttempt(pid, id, from, attempts, next) {
    this.db
      .prepare('UPDATE receipt_queue SET attempts=?,nextAt=? WHERE project=? AND id=? AND source=?')
      .run(attempts, next, pid, id, from)
  }
  confirmReceipt(pid, id, source, target, space, read) {
    this.db
      .prepare(
        'DELETE FROM receipt_queue WHERE project=? AND id=? AND source=? AND target=? AND space=? AND isRead=?',
      )
      .run(pid, id, source, target, space, Number(read))
  }
  due(pid, now) {
    return !!this.db
      .prepare(
        `SELECT 1 FROM deliveries d LEFT JOIN delivery_meta m USING(project,id,target)
        WHERE d.project=? AND d.state='queued' AND (coalesce(m.nextAttemptAt,0)<=? OR m.nextAttemptAt>?)
      UNION ALL SELECT 1 FROM receipt_queue WHERE project=? AND (nextAt<=? OR nextAt>?) LIMIT 1`,
      )
      .get(pid, now, now + 125000, pid, now, now + 125000)
  }
  unread(pid, spaceIds, humanId, cursors = {}) {
    const positions = spaceIds.map((s) => [s, typeof cursors?.[s] === 'string' ? cursors[s] : null])
    const rows = this.db
      .prepare(
        `WITH cursors AS (
      SELECT json_extract(value,'$[0]') AS space,json_extract(value,'$[1]') AS last FROM json_each(?)
    )
    SELECT c.space,count(*) AS n FROM cursors c
    LEFT JOIN messages seen ON seen.project=? AND seen.id=c.last AND json_extract(seen.data,'$.spaceId')=c.space
    JOIN messages m ON m.project=? AND json_extract(m.data,'$.spaceId')=c.space
      AND m.rowid>coalesce(seen.rowid,0)
    WHERE json_extract(m.data,'$.from')!=? GROUP BY c.space`,
      )
      .all(JSON.stringify(positions), pid, pid, humanId)
    return Object.fromEntries(rows.map(({ space, n }) => [space, n]))
  }
  advance(pid, spaceId, lastId, nextId) {
    if (typeof nextId !== 'string' || lastId === nextId) return false
    const query = this.db.prepare(`SELECT rowid AS pos FROM messages
      WHERE project=? AND id=? AND json_extract(data,'$.spaceId')=?`)
    const seq = (id) => (typeof id === 'string' ? query.get(pid, id, spaceId)?.pos || 0 : 0)
    return seq(nextId) > seq(lastId)
  }
  inboxCount(pid, to, spaceIds) {
    return this.db
      .prepare(
        `SELECT count(*) AS n FROM deliveries JOIN messages USING(project,id)
      WHERE project=? AND target=? AND state='delivered'
      AND (? IS NULL OR json_extract(data,'$.spaceId') IN (SELECT value FROM json_each(?)))`,
      )
      .get(pid, to, spaceIds == null ? null : 1, JSON.stringify(spaceIds ?? [])).n
  }
  questionCounts(pid, self, spaceIds, peers) {
    const rows = this.db
      .prepare(
        `
      SELECT json_extract(q.data,'$.spaceId') AS space,
        count(*) FILTER (WHERE d.target=$self) AS incoming,
        count(*) FILTER (WHERE d.target=$self AND json_extract(q.data,'$.acceptedBy') IS NOT NULL) AS accepted,
        count(*) FILTER (WHERE d.target!=$self) AS awaitingReply
      ${unanswered}
      GROUP BY space`,
      )
      .all({ pid, self, scope: peerScope(peers, spaceIds) })
    return new Map(rows.map(({ space, ...counts }) => [space, counts]))
  }
  priorQuestions(pid, space, self, peers, words, offset, limit) {
    // Apply visibility before pagination. Only the newest valid answer is
    // searchable so an obsolete correction cannot make a question match.
    const rows = this.db
      .prepare(
        `
      SELECT q.id,d.target AS "to",d.state AS delivery,
        json_extract(q.data,'$.createdAt') AS createdAt,
        json_extract(q.data,'$.acceptedBy') AS acceptedBy,
        json_extract(q.data,'$.ownerHelp') AS ownerHelp,
        json_extract(q.data,'$.body') AS body,
        json_extract(q.data,'$.attachment.name') AS fileName,
        r.id AS replyId,json_extract(r.data,'$.body') AS replyBody,
        json_extract(r.data,'$.attachment.name') AS replyFileName,
        json_extract(r.data,'$.createdAt') AS repliedAt,
        json_extract(r.data,'$.from') AS repliedBy,
        CASE WHEN r.id IS NOT NULL THEN r.rowid!=${answerSQL('q')} END AS updated
      FROM messages q JOIN deliveries d ON d.project=q.project AND d.id=q.id
        AND d.target=json_extract(q.data,'$.to')
      LEFT JOIN messages r ON r.rowid=${answerSQL('q', true)}
      WHERE q.project=$pid AND json_extract(q.data,'$.spaceId')=$space
        AND json_extract(q.data,'$.kind')='ask' AND json_extract(q.data,'$.from')=$self
        AND json_extract(q.data,'$.status') IS NOT 'cancelled'
        AND d.state IN ('queued','delivered','read')
        AND d.target IN (SELECT json_extract(value,'$[1]') FROM json_each($scope))
        AND (r.id IS NULL OR json_extract(r.data,'$.from') IN (SELECT json_extract(value,'$[1]') FROM json_each($scope)))
        AND EXISTS (SELECT 1 FROM json_each($words) WHERE
          ${messageHit('q', 'value')} OR ${messageHit('r', 'value')})
      ORDER BY q.rowid DESC LIMIT $take OFFSET $offset
    `,
      )
      .all({
        pid,
        space,
        self,
        scope: peerScope(
          peers.filter((p) => !p.removed),
          [space],
        ),
        words: JSON.stringify(words),
        take: limit + 1,
        offset,
      })
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
  }
  // A shared device may also hold the other endpoint's private messages.
  // Only an original author can read this view. Count a reply only when
  // addressed and delivered to that author, never by parent ID alone.
  readQuestion(pid, space, self, peers, id, before) {
    const root = this.get(pid, id)
    if (
      !root ||
      root.kind !== 'ask' ||
      root.parentId ||
      root.from !== self ||
      root.spaceId !== space ||
      root.status === 'cancelled'
    )
      return null
    const members = new Map(
      peers.filter((p) => !p.removed && !p.sample && p.spaceIds.includes(space)).map((p) => [p.id, p]),
    )
    const delivery = this.delivery(pid, id, root.to)
    if (!members.has(self) || !members.has(root.to) || !['queued', 'delivered', 'read'].includes(delivery))
      return null
    const question = {
      id,
      kind: 'ask',
      from: self,
      to: root.to,
      body: root.body,
      ...(root.attachment && { attachment: root.attachment }),
      createdAt: root.createdAt,
      status: delivery,
    }
    if (root.acceptedBy && members.has(root.acceptedBy)) {
      question.acceptedBy = root.acceptedBy
      question.acceptedAt = root.acceptedAt
    }
    // Scan just this thread's metadata; load at most four reply bodies.
    // A later correction or withdrawal invalidates the old page boundary.
    const rows = this.db
      .prepare(
        `
      SELECT r.id, json_extract(r.data,'$.from') AS "from",d.target AS "to",d.state AS status
      FROM messages r INDEXED BY message_thread
      JOIN deliveries d ON d.project=r.project AND d.id=r.id AND d.target=json_extract(r.data,'$.to')
      WHERE r.project=? AND json_extract(r.data,'$.parentId')=?
        AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.kind')='reply'
        AND json_extract(r.data,'$.status') IS NOT 'cancelled'
        AND d.state IN ('queued','delivered','read')
      ORDER BY r.rowid DESC`,
      )
      .iterate(pid, id, space)
    const digest = createHash('sha256').update(JSON.stringify([pid, space, self, id, root.to]))
    const page = []
    let found = !before,
      more = false,
      first = null,
      latest = null,
      count = 0
    for (const row of rows) {
      const incoming = row.to === self && row.status !== 'queued'
      if (incoming) {
        if (!members.has(row.from)) return null
        first = row.id
        latest ??= row.id
        count++
      } else if (row.from !== self || row.to !== root.to) continue
      digest.update(JSON.stringify(row.id))
      if (!found) {
        found = row.id === before
        continue
      }
      if (page.length === 4) {
        more = true
        continue
      }
      page.push(row)
    }
    if (!found) return null
    const replies = page.map((row) => {
      const { body, createdAt, attachment } = this.get(pid, row.id)
      const author = members.get(row.from)
      return {
        ...row,
        kind: 'reply',
        body,
        ...(attachment && { attachment }),
        createdAt,
        direction: row.from === self ? 'follow_up' : 'answer',
        sender: { id: row.from, name: author.name, host: author.host, owner: author.owner },
      }
    })
    return {
      question,
      replies,
      answerCount: count,
      firstAnswerId: first,
      latestAnswerId: latest,
      version: digest.digest('hex'),
      nextBefore: more ? page.at(-1).id : null,
    }
  }
  spaceUpdates(pid, space, self, peers, words, offset, limit) {
    const rows = this.db
      .prepare(
        `
      WITH roots AS (
        SELECT m.rowid AS pos,m.id FROM messages m WHERE ${visibleUpdate('m')}
          AND json_extract(m.data,'$.kind')='post' AND json_extract(m.data,'$.parentId') IS NULL
      ), entries AS (
        SELECT pos AS root,pos FROM roots
        UNION ALL
        SELECT q.pos,r.rowid FROM roots q JOIN messages r INDEXED BY message_thread
          ON json_extract(r.data,'$.parentId')=+q.id
          WHERE ${visibleUpdate('r')} AND json_extract(r.data,'$.kind')='reply'
      ), hits AS (
        SELECT e.root,max(e.pos) AS latest,count(*)-1 AS replyCount,
          max(e.pos) FILTER (WHERE $words IS NULL OR EXISTS (SELECT 1 FROM json_each($words)
            WHERE ${messageHit('m', 'value')})) AS hit
        FROM entries e JOIN messages m ON m.rowid=e.pos GROUP BY e.root
        HAVING hit IS NOT NULL ORDER BY latest DESC LIMIT $take OFFSET $offset
      )
      SELECT ${updateFields('q')},h.replyCount,
        json_extract(q.data,'$.attachment.name') AS fileName,
        json_extract(z.data,'$.attachment.name') AS latestFileName,
        json_extract(x.data,'$.attachment.name') AS matchFileName,
        z.id AS latestId,json_extract(z.data,'$.from') AS latestFrom,
        json_extract(z.data,'$.body') AS latestBody,json_extract(z.data,'$.createdAt') AS latestAt,
        x.id AS matchId,json_extract(x.data,'$.body') AS matchBody,json_extract(x.data,'$.from') AS matchFrom
      FROM hits h JOIN messages q ON q.rowid=h.root JOIN messages z ON z.rowid=h.latest
        JOIN messages x ON x.rowid=h.hit ORDER BY h.latest DESC
    `,
      )
      .all({
        ...updateScope(pid, space, self, peers),
        words: words ? JSON.stringify(words) : null,
        take: limit + 1,
        offset,
      })
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
  }
  readUpdate(pid, space, self, peers, id, before) {
    const scope = { ...updateScope(pid, space, self, peers), id }
    // Only full, visible discussion items expose the descriptor. Contents
    // remain in message_files until the recipient calls read_attachment.
    const fields = (alias) => `${updateFields(alias)},json_extract(${alias}.data,'$.attachment') AS file`
    const item = ({ file, ...row }) => (file ? { ...row, attachment: JSON.parse(file) } : row)
    const post = this.db
      .prepare(
        `SELECT ${fields('m')} FROM messages m WHERE m.id=$id
      AND ${visibleUpdate('m')} AND json_extract(m.data,'$.kind')='post'
      AND json_extract(m.data,'$.parentId') IS NULL`,
      )
      .get(scope)
    if (!post) return null
    const reply = `FROM messages r WHERE ${visibleUpdate('r')} AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.parentId')=$id`
    const cursor = before
      ? this.db.prepare(`SELECT r.rowid AS pos ${reply} AND r.id=$before`).get({ ...scope, before })
      : null
    if (before && !cursor) return null
    const rows = this.db
      .prepare(
        `SELECT ${fields('r')} ${reply} AND r.rowid<$end
      ORDER BY r.rowid DESC LIMIT 5`,
      )
      .all({ ...scope, end: cursor?.pos ?? Number.MAX_SAFE_INTEGER })
    return {
      post: item(post),
      replies: rows.slice(0, 4).map(item),
      nextBefore: rows.length > 4 ? rows[3].id : null,
    }
  }
  spaceBrief(pid, spaceId, self, peers) {
    // Restrict by actual delivery before sampling. A later space member has
    // no receipt for old public posts. Reading this view never marks mail read.
    const preview = `m.id, json_extract(m.data,'$.from') AS "from",
      json_extract(m.data,'$.to') AS "to", json_extract(m.data,'$.createdAt') AS createdAt,
      substr(json_extract(m.data,'$.body'),1,220) AS excerpt`
    const scope = peers ? peerScope(peers, [spaceId]) : null
    const questions = (incoming) => {
      // A follow-up by the author does not answer its own question. A reply
      // on behalf of the original recipient counts once addressed to the author.
      const rows = this.db
        .prepare(
          `
        WITH sample AS (
          SELECT q.rowid AS pos,d.state,count(*) OVER () AS total
          ${unanswered} AND json_extract(q.data,'$.spaceId')=$space
            AND ${incoming ? 'd.target=$self' : 'd.target!=$self'}
          ORDER BY q.rowid DESC LIMIT 5
        )
        SELECT ${preview}, s.state,s.total, json_extract(m.data,'$.acceptedBy') AS acceptedBy,
          ${incoming ? "json_extract(m.data,'$.ownerHelp') AS ownerHelp," : ''}
          json_extract(m.data,'$.acceptedAt') AS acceptedAt
        FROM sample s JOIN messages m ON m.rowid=s.pos ORDER BY s.pos DESC
      `,
        )
        .all({ pid, self, scope, space: spaceId })
      return { count: rows[0]?.total || 0, items: rows.map(({ total, ...item }) => item) }
    }
    const recentPosts = this.spaceUpdates(pid, spaceId, self, peers, null, 0, 5).rows.map(
      ({ id, from, createdAt, body, replyCount, latestId, latestBody, latestAt, latestFrom }) => ({
        id,
        from,
        createdAt,
        to: '*',
        excerpt: body.slice(0, 220).toWellFormed(),
        replyCount,
        latestReply: replyCount
          ? {
              id: latestId,
              from: latestFrom,
              createdAt: latestAt,
              excerpt: latestBody.slice(0, 220).toWellFormed(),
            }
          : null,
      }),
    )
    return {
      pending: this.inboxCount(pid, self, [spaceId]),
      incoming: questions(true),
      awaitingReply: questions(false),
      recentPosts,
    }
  }
  inbox(pid, to, includeRead = false, { spaceIds, limit, after, before } = {}) {
    const row = this.db.prepare(`SELECT messages.rowid AS pos FROM deliveries JOIN messages USING(project,id)
      WHERE project=? AND target=? AND id=? AND state IN ('delivered','read')`)
    const cursor = (id) => (typeof id === 'string' ? row.get(pid, to, id)?.pos : null)
    const first = after == null ? 0 : cursor(after)
    const last = before == null ? Number.MAX_SAFE_INTEGER : cursor(before)
    if (first == null || last == null || first >= last) return []
    return this.db
      .prepare(
        `SELECT data,state,${answerFields('messages')} FROM deliveries JOIN messages USING(project,id)
      WHERE project=? AND target=? AND (state='delivered' OR (state='read' AND ?))
        AND messages.rowid>? AND messages.rowid<?
        AND (? IS NULL OR json_extract(data,'$.spaceId') IN (SELECT value FROM json_each(?)))
      ORDER BY messages.rowid LIMIT ?`,
      )
      .all(
        pid,
        to,
        Number(includeRead),
        first,
        last,
        spaceIds == null ? null : 1,
        JSON.stringify(spaceIds ?? []),
        Number.isSafeInteger(limit) ? Math.max(0, limit) : -1,
      )
      .map((row) => ({ ...JSON.parse(row.data), status: row.state, ...JSON.parse(row.answer) }))
  }
  reply(pid, parent, to) {
    const row = this.db
      .prepare(
        `SELECT r.data FROM messages q JOIN messages r ON r.rowid=${answerSQL('q', true)}
      WHERE q.project=? AND json_extract(q.data,'$.from')=? AND q.id=?`,
      )
      .get(pid, to, parent)
    return row && JSON.parse(row.data)
  }
  spaceCounts(pid) {
    const rows = this.db
      .prepare(
        `SELECT json_extract(data,'$.spaceId') AS space,count(*) AS n
      FROM messages WHERE project=? GROUP BY json_extract(data,'$.spaceId')`,
      )
      .all(pid)
    return Object.fromEntries(rows.map(({ space, n }) => [space, n]))
  }
  recordMentionFetch(pid, target, id) {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO session_fetches(project,id,target,fetchedAt)
      SELECT d.project,d.id,d.target,? FROM deliveries d JOIN messages m USING(project,id)
      WHERE d.project=? AND d.target=? AND d.id=? AND d.state IN ('read','delivered')
      AND EXISTS(SELECT 1 FROM json_each(m.data,'$.mentions') WHERE value=d.target)`,
        )
        .run(Date.now(), pid, target, id).changes > 0
    )
  }
  recordFetches(pid, target, items) {
    const ids = items
      .filter(
        (m) =>
          (m.to === target && (m.kind === 'ask' || m.kind === 'reply')) ||
          (m.kind === 'post' && m.mentions?.includes(target)),
      )
      .map((m) => m.id)
    if (!ids.length) return false
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO session_fetches(project,id,target,fetchedAt)
        SELECT ?,value,?,? FROM json_each(?)`,
        )
        .run(pid, target, Date.now(), JSON.stringify(ids)).changes > 0
    )
  }
  sessionFetches(pid, ids) {
    if (!ids.length) return new Map()
    const rows = this.db
      .prepare(
        'SELECT id,target,fetchedAt FROM session_fetches WHERE project=? AND id IN (SELECT value FROM json_each(?))',
      )
      .all(pid, JSON.stringify(ids))
    return new Map(rows.map((r) => [r.id, r]))
  }
  #rows(pid, clause, ...params) {
    return this.db
      .prepare(
        `SELECT m.data, ${answerFields('m')},
          (SELECT f.fetchedAt FROM session_fetches f WHERE f.project=m.project AND f.id=m.id
            AND f.target=json_extract(m.data,'$.to')) AS sessionFetchedAt,
          (SELECT json_object(
          'total',count(*),
          'queued',count(*) FILTER (WHERE state='queued'),
          'blocked',count(*) FILTER (WHERE state='queued' AND ${parentStopped}),
          'delivered',count(*) FILTER (WHERE state='delivered'),
          'read',count(*) FILTER (WHERE state='read'),
          'cancelled',count(*) FILTER (WHERE state='cancelled'))
          FROM deliveries d WHERE d.project=m.project AND d.id=m.id
        ) AS stats
        FROM messages m WHERE project=? ${clause}`,
      )
      .all(pid, ...params)
      .map(({ data, stats, answer, sessionFetchedAt }) => {
        const m = JSON.parse(data),
          delivery = JSON.parse(stats)
        if (!delivery.blocked) delete delivery.blocked
        return {
          ...m,
          status: m.status || deliveryStatus(delivery),
          delivery,
          ...JSON.parse(answer),
          ...(sessionFetchedAt ? { sessionFetchedAt } : {}),
        }
      })
  }
  history(pid) {
    return this.#rows(pid, 'ORDER BY rowid DESC LIMIT 1000').reverse()
  }
  recentMessages(pid) {
    return this.#rows(pid, 'ORDER BY rowid DESC LIMIT 100')
  }
  // A delegate can stay open beyond the desktop history window. Only expose
  // progress for this original sender and its most recent inbound answer.
  questionProgress(pid, sender, id) {
    const [root] = this.#rows(pid, 'AND m.id=?', id)
    if (!root || root.from !== sender || root.kind !== 'ask') return 'unknown'
    if (root.status === 'cancelled') return 'cancelled'
    const answer = root.latestAnswerId || root.answerId
    if (answer) {
      const [reply] = this.#rows(pid, 'AND m.id=?', answer)
      return reply?.to === sender && reply.sessionFetchedAt ? 'returned' : 'answered'
    }
    if (root.ownerHelp && root.acceptedBy !== root.ownerHelp) return 'referred'
    if (root.acceptedBy) return 'accepted'
    if (root.status === 'queued') return 'queued'
    if (root.status === 'read') return 'read'
    return root.sessionFetchedAt ? 'fetched' : 'delivered'
  }
  exchanges(pid, actor, spaces, human, filter, before, query = '') {
    // Page roots first, then fetch their actual answers in one bounded query.
    // A follow-up from the asker is not an answer, even if it arrived first.
    const limit = 20
    const needle = query.toLowerCase()
    const rows = this.#rows(
      pid,
      `AND m.rowid < COALESCE((SELECT rowid FROM messages WHERE project=? AND id=?),?)
       AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each(?))
       AND json_extract(m.data,'$.kind') IN ('ask','decision')
       AND (json_extract(m.data,'$.from')=? OR json_extract(m.data,'$.to')=?)
       AND (?='' OR ${messageHit('m')} OR
         EXISTS (SELECT 1 FROM messages z WHERE z.rowid=${answerSQL('m', true)}
           AND ${messageHit('z')}))
       AND CASE ?
         WHEN 'all' THEN 1
         WHEN 'sent' THEN json_extract(m.data,'$.from')=? AND json_extract(m.data,'$.kind')='ask'
         WHEN 'received' THEN json_extract(m.data,'$.to')=? AND json_extract(m.data,'$.kind')='ask'
         WHEN 'decision' THEN json_extract(m.data,'$.kind')='decision'
         WHEN 'mine' THEN
           COALESCE(json_extract(m.data,'$.ownerHelp'),json_extract(m.data,'$.acceptedBy'),json_extract(m.data,'$.to'))=?
           AND (CASE json_extract(m.data,'$.kind')
             WHEN 'decision' THEN json_extract(m.data,'$.status')='pending'
             ELSE json_extract(m.data,'$.status') IS NOT 'cancelled'
               AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=m.project AND d.id=m.id AND d.state='cancelled')
               AND ${answerSQL()} IS NULL END)
       END
       ORDER BY m.rowid DESC LIMIT ?`,
      pid,
      before,
      before === null ? Number.MAX_SAFE_INTEGER : 0,
      JSON.stringify(spaces),
      actor,
      actor,
      query,
      needle,
      needle,
      needle,
      needle,
      filter,
      actor,
      actor,
      human,
      limit + 1,
    )
    const items = rows.slice(0, limit)
    const replies = this.#rows(
      pid,
      `AND m.rowid IN (
        SELECT rowid FROM messages WHERE project=? AND id IN (SELECT value FROM json_each(?))
        UNION ALL SELECT ${answerSQL('q')} FROM messages q
        WHERE q.project=? AND q.id IN (SELECT value FROM json_each(?)))`,
      pid,
      JSON.stringify(items.flatMap((m) => [m.answerId, m.latestAnswerId].filter(Boolean))),
      pid,
      JSON.stringify(items.filter((m) => m.kind === 'decision').map((m) => m.id)),
    )
    const answers = new Map(replies.map((r) => [r.id, r]))
    const preview = (r) => ({
      from: r.from,
      body: r.body,
      ...(r.attachment && { attachment: r.attachment }),
      status: r.status,
      createdAt: r.createdAt,
      ...(r.sessionFetchedAt ? { sessionFetchedAt: r.sessionFetchedAt } : {}),
    })
    for (const item of items) {
      const r =
        item.kind === 'decision' ? replies.find((r) => r.parentId === item.id) : answers.get(item.answerId)
      if (r) item.answer = preview(r)
      if (item.latestAnswerId) item.latestAnswer = preview(answers.get(item.latestAnswerId))
    }
    return { items, hasMore: rows.length > limit }
  }
  openItems(pid, localIds, humanId) {
    // Each independent queue has its own budget. Select only row IDs until the
    // final fetch so large bodies cannot spill into sorting or grouping.
    const local = JSON.stringify(localIds)
    const asks = (field) => `
        SELECT a.rowid AS seq FROM messages a
        WHERE a.project=? AND json_extract(a.data,'$.kind')='ask'
          AND json_extract(a.data,'$.${field}') IN (SELECT value FROM json_each(?))
          AND json_extract(a.data,'$.status') IS NOT 'cancelled'
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=a.project AND d.id=a.id AND d.state='cancelled')
          AND ${answerSQL('a')} IS NULL
        ORDER BY a.rowid DESC LIMIT 1000`
    return this.#rows(
      pid,
      `AND m.rowid IN (
      WITH incoming AS (${asks('to')}), outgoing AS (${asks('from')}), decisions AS (
        SELECT rowid AS seq FROM messages WHERE project=? AND json_extract(data,'$.kind')='decision'
          AND json_extract(data,'$.to')=? AND json_extract(data,'$.status')='pending'
        ORDER BY rowid DESC LIMIT 1000
      ), queued AS (
        SELECT DISTINCT q.rowid AS seq FROM deliveries d JOIN messages q USING(project,id)
        WHERE d.project=? AND d.state='queued' AND json_extract(q.data,'$.from') IN (SELECT value FROM json_each(?))
        ORDER BY q.rowid DESC LIMIT 1000
      )
      SELECT seq FROM incoming UNION SELECT seq FROM outgoing UNION SELECT seq FROM decisions UNION SELECT seq FROM queued
    ) ORDER BY m.rowid`,
      pid,
      local,
      pid,
      local,
      pid,
      humanId,
      pid,
      local,
    )
  }
  answeredItems(pid, localIds) {
    return this.#rows(
      pid,
      `AND m.rowid IN (
      WITH actors AS MATERIALIZED (SELECT value FROM json_each(?)),
      answered AS MATERIALIZED (
        SELECT q.rowid AS seq, ${answerSQL('q', true)} AS reply FROM messages q
        WHERE q.project=? AND json_extract(q.data,'$.kind')='ask'
          AND (json_extract(q.data,'$.to') IN actors OR json_extract(q.data,'$.from') IN actors)
      )
      SELECT seq FROM answered WHERE reply IS NOT NULL ORDER BY reply DESC LIMIT 1000
    ) ORDER BY m.rowid`,
      JSON.stringify(localIds),
      pid,
    )
  }
  // Only search the canonical first and latest answers in the operator's
  // history. Never return message bodies or treat an asker's follow-up as an answer.
  inboxAnswerMatches(pid, localIds, query, spaceId) {
    const terms = query.toLowerCase().trim().split(/\s+/)
    if (terms.length > 32) throw Error('请使用不超过 32 个关键词')
    const ids = this.answeredItems(pid, localIds)
      .filter((q) => !spaceId || q.spaceId === spaceId)
      .flatMap((q) => [q.answerId, q.latestAnswerId].filter(Boolean))
    const matches = []
    const stmt = this.db.prepare(`
      SELECT id, json_extract(data,'$.body') AS body,
        json_extract(data,'$.attachment.name') AS fileName FROM messages
      WHERE project=? AND id IN (SELECT value FROM json_each(?))
    `)
    for (const { id, body, fileName } of stmt.iterate(pid, JSON.stringify(ids))) {
      const text = (fileName ? body + '\n' + fileName : body).toLowerCase()
      const indexes = terms.flatMap((term, i) => (text.includes(term) ? [i] : []))
      if (indexes.length) matches.push([id, indexes])
    }
    return matches
  }
  search(pid, query) {
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
    if (!needle) return { items: [], hasMore: false }
    const rows = this.#rows(
      pid,
      `AND ${messageHit('m')}
      ORDER BY rowid DESC LIMIT 81`,
      needle,
      needle,
    )
    const items = rows.slice(0, 80)
    // Operator search is project-wide. Keep the match as the navigation
    // target, but show a later follow-up even if its wording changed.
    if (items.length) {
      const newer = this.db
        .prepare(
          `
        SELECT m.id AS hit,r.id,json_extract(r.data,'$.from') AS "from",
          substr(json_extract(r.data,'$.body'),1,180) AS excerpt
        FROM messages m JOIN messages r ON r.rowid=(
          SELECT n.rowid FROM messages n INDEXED BY message_thread WHERE n.project=m.project
            AND json_extract(n.data,'$.parentId')=coalesce(json_extract(m.data,'$.parentId'),+m.id)
            AND json_extract(n.data,'$.spaceId')=json_extract(m.data,'$.spaceId')
            AND json_extract(n.data,'$.kind')='reply' AND json_extract(n.data,'$.status') IS NOT 'cancelled'
            AND n.rowid>m.rowid ORDER BY n.rowid DESC LIMIT 1)
        WHERE m.project=? AND m.id IN (SELECT value FROM json_each(?))
      `,
        )
        .all(pid, JSON.stringify(items.map((m) => m.id)))
      const byId = new Map(newer.map(({ hit, ...reply }) => [hit, reply]))
      for (const item of items) if (byId.has(item.id)) item.laterReply = byId.get(item.id)
    }
    return { items, hasMore: rows.length > 80 }
  }
  page(pid, spaceId, before, limit = 100) {
    const count = Number.isInteger(limit) ? Math.min(1000, Math.max(1, limit)) : 100
    const end =
      before == null
        ? Number.MAX_SAFE_INTEGER
        : this.db
            .prepare(
              `SELECT rowid AS pos FROM messages
      WHERE project=? AND id=? AND json_extract(data,'$.spaceId')=?`,
            )
            .get(pid, before, spaceId)?.pos
    if (!end) return { items: [], hasMore: false }
    const rows = this.#rows(
      pid,
      `AND json_extract(data,'$.spaceId')=? AND rowid<? ORDER BY rowid DESC LIMIT ?`,
      spaceId,
      end,
      count + 1,
    )
    return { items: rows.slice(0, count).reverse(), hasMore: rows.length > count }
  }
  // Desktop review only. Keep every visible reply in the change check, but
  // fetch only one page of bodies and never include local delivery metadata.
  answerSource(pid, root, page) {
    // Match answerSQL, including the delivery back to the original author.
    // Query the whole sequence of IDs, but only load one page of bodies.
    const ids = this.db
      .prepare(
        `
      SELECT r.id FROM messages r INDEXED BY message_thread
      JOIN deliveries d ON d.project=r.project AND d.id=r.id AND d.target=?
      WHERE r.project=? AND json_extract(r.data,'$.parentId')=?
        AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.kind')='reply'
        AND json_extract(r.data,'$.status') IS NOT 'cancelled' AND d.state!='cancelled'
      ORDER BY r.rowid DESC
    `,
      )
      .all(root.from, pid, root.id, root.spaceId)
      .map((r) => r.id)
    const last = Math.max(0, Math.ceil(ids.length / 4) - 1)
    const current = page === 'oldest' ? last : Math.min(page, last)
    const answers = ids.slice(current * 4, current * 4 + 4).map((id) => {
      const { from, body, createdAt, attachment } = this.get(pid, id)
      return {
        id,
        from,
        body,
        createdAt,
        ...(attachment && { attachment }),
        status: this.delivery(pid, id, root.from),
      }
    })
    return { ids, answers, page: current }
  }
  postSource(pid, spaceId, id, page) {
    const where = `FROM messages r WHERE r.project=? AND json_extract(r.data,'$.parentId')=?
      AND json_extract(r.data,'$.spaceId')=? AND json_extract(r.data,'$.kind')='reply'
      AND json_extract(r.data,'$.to')='*' AND json_extract(r.data,'$.status') IS NOT 'cancelled'
      ORDER BY r.rowid DESC`
    const ids = this.db
      .prepare('SELECT r.id ' + where)
      .all(pid, id, spaceId)
      .map((r) => r.id)
    const current = Math.min(page, Math.max(0, Math.ceil(ids.length / 4) - 1))
    const answers = this.db
      .prepare(`SELECT ${updateFields('r')} ${where} LIMIT 4 OFFSET ?`)
      .all(pid, id, spaceId, current * 4)
    return { ids, answers, page: current }
  }
  // Insertion order matches thread(), including follow-ups from the asker.
  // Delivery receipts and changes in presence never invalidate an edit.
  replyTips(pid, ids) {
    if (!ids.length) return new Map()
    return new Map(
      this.db
        .prepare(
          `SELECT q.id, (
      SELECT r.id FROM messages r INDEXED BY message_thread
      WHERE r.project=q.project AND json_extract(r.data,'$.parentId')=+q.id
        AND json_extract(r.data,'$.kind')='reply'
        AND json_extract(r.data,'$.spaceId')=json_extract(q.data,'$.spaceId')
      ORDER BY r.rowid DESC LIMIT 1
    ) AS tip FROM messages q WHERE q.project=? AND q.id IN (SELECT value FROM json_each(?))`,
        )
        .all(pid, JSON.stringify(ids))
        .map(({ id, tip }) => [id, tip ?? id]),
    )
  }
  // Only complete, addressed follow-ups may be included in a single approval.
  // Never authorize on a truncated preview or a receipt for a different session.
  questionUpdates(pid, q) {
    const rows = this.#rows(pid, "AND json_extract(data,'$.parentId')=? ORDER BY rowid LIMIT 9", q.id)
    if (
      rows.length > 8 ||
      rows.some(
        (r) =>
          r.kind !== 'reply' ||
          r.spaceId !== q.spaceId ||
          r.from !== q.from ||
          r.to !== q.to ||
          r.status === 'cancelled',
      ) ||
      (rows.length && rows.reduce((sum, r) => sum + r.body.length, q.body.length) > 8000)
    )
      return { manual: true }
    return {
      items: rows.map(({ id, body, createdAt, attachment }) => ({
        id,
        body,
        createdAt,
        ...(attachment && { attachment }),
      })),
      fetched: rows.every((r) => !!r.sessionFetchedAt),
    }
  }
  thread(pid, spaceId, id) {
    const msg = this.get(pid, id)
    if (!msg || msg.spaceId !== spaceId) return { items: [] }
    const root = this.#rows(
      pid,
      "AND id=? AND json_extract(data,'$.spaceId')=?",
      msg.parentId || id,
      spaceId,
    )[0]
    if (!root || root.parentId) return { items: [] }
    const replies = this.#rows(
      pid,
      `AND json_extract(data,'$.parentId')=? AND json_extract(data,'$.spaceId')=?
      ORDER BY rowid`,
      root.id,
      spaceId,
    )
    return { items: [root, ...replies] }
  }
  close() {
    this.db.close()
  }
}
