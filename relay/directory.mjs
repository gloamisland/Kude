import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { sharedGit, sharedRefs, validDirectoryText } from './resources.mjs'

// Only this module has a database handle. Message payloads never enter it.
const secret = () => randomBytes(32).toString('base64url')
const digest = (value) => createHash('sha256').update(value).digest('hex')
export const isId = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)
export const allowed = (space, memberId) => space && (!space.memberIds || space.memberIds.includes(memberId))
export const fail = (condition, status = 400, code = 'bad_request') => {
  if (!condition) throw Object.assign(new Error(code), { status, code })
}

function label(value, length = 128, optional = false) {
  fail(typeof value === 'string' && value.length <= length && (optional || value.trim()))
  fail(validDirectoryText(value, length > 128))
  return value.trim()
}

function normalizeSpace(input, creator) {
  fail(isId(input?.id))
  const space = {
    id: input.id,
    name: label(input.name),
    description: label(input.description ?? '', 2048, true),
  }
  if (input.memberIds != null) {
    fail(Array.isArray(input.memberIds) && input.memberIds.length <= 64 && input.memberIds.every(isId))
    space.memberIds = [...new Set([...input.memberIds, creator])]
  }
  return space
}

// Small single-instance teams. One synchronous transaction per directory edit.
export function openDirectory(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS project_git (
      project TEXT PRIMARY KEY REFERENCES projects(id), remote TEXT NOT NULL, branch TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS members (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL REFERENCES projects(id),
      is_admin INTEGER NOT NULL, token_hash TEXT UNIQUE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_project ON members(project);
    CREATE TABLE IF NOT EXISTS invites (
      hash TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS invites_by_project ON invites(project, expires);
    CREATE TABLE IF NOT EXISTS invitation_records (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id),
      digest TEXT UNIQUE, hint TEXT NOT NULL, expires INTEGER NOT NULL,
      closed INTEGER, result TEXT, recipient TEXT REFERENCES members(id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS invite_history ON invitation_records(project, closed, expires);
    -- An older service stored only the digest. Preserve unspent codes without
    -- needing access to the original secret or guessing a recipient.
    INSERT OR IGNORE INTO invitation_records(id,project,digest,hint,expires)
      SELECT lower(hex(randomblob(16))), project, hash, '', expires FROM invites;
    CREATE TABLE IF NOT EXISTS device_labels (
      member TEXT PRIMARY KEY REFERENCES members(id), label TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS member_people (
      member TEXT PRIMARY KEY REFERENCES members(id), person TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_person ON member_people(person);

    -- Wire memberId remains the device address. Never infer authority from
    -- the old display-only member_people table, owner names or device labels.
    CREATE TABLE IF NOT EXISTS identity_devices (
      device TEXT PRIMARY KEY REFERENCES members(id), identity TEXT NOT NULL REFERENCES members(id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS devices_of_identity ON identity_devices(identity);
    CREATE TABLE IF NOT EXISTS recovery_contacts (
      identity TEXT PRIMARY KEY REFERENCES members(id), guardian TEXT NOT NULL REFERENCES members(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS identity_codes (
      identity TEXT NOT NULL REFERENCES members(id), kind TEXT NOT NULL,
      issuer TEXT NOT NULL REFERENCES members(id), hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL,
      PRIMARY KEY(identity,kind)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS spaces (
      project TEXT NOT NULL REFERENCES projects(id), id TEXT NOT NULL, creator TEXT NOT NULL,
      info TEXT NOT NULL, PRIMARY KEY(project, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS agents (
      project TEXT NOT NULL REFERENCES projects(id), id TEXT NOT NULL,
      member TEXT NOT NULL REFERENCES members(id), info TEXT,
      PRIMARY KEY(project, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_member ON agents(member);
    -- Device-scoped, opaque idempotency keys. Neither message IDs nor the
    -- chosen destination or message text are needed by the relay.
    CREATE TABLE IF NOT EXISTS handoff_owners (
      member TEXT NOT NULL REFERENCES members(id), slot TEXT NOT NULL,
      holder TEXT NOT NULL, PRIMARY KEY(member,slot)
    ) STRICT;
    -- A member may have many Agents, but only one immutable human endpoint.
    -- Reserve it even when no human address is currently advertised.
    CREATE TABLE IF NOT EXISTS human_endpoints (
      member TEXT PRIMARY KEY REFERENCES members(id), project TEXT NOT NULL,
      id TEXT NOT NULL, UNIQUE(project,id)
    ) STRICT;
    INSERT OR IGNORE INTO human_endpoints(member,project,id)
      SELECT member,project,id FROM agents WHERE json_extract(info,'$.host')='Human' ORDER BY rowid;
  `)
  const stmt = (sql) => db.prepare(sql)
  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  function members(project) {
    return stmt(
      'SELECT m.id, m.owner, m.is_admin, d.label, p.person, COALESCE(i.identity,m.id) AS identityId FROM members m LEFT JOIN identity_devices i ON i.device=m.id LEFT JOIN device_labels d ON d.member=m.id LEFT JOIN member_people p ON p.member=m.id WHERE m.project=? AND m.token_hash IS NOT NULL',
    )
      .all(project)
      .map(({ id, owner, is_admin, label, person, identityId }) => ({
        identityId,
        id,
        owner,
        ...(person ? { personId: person } : {}),
        ...(label ? { deviceLabel: label } : {}),
        isAdmin: !!is_admin,
      }))
  }

  // The first device id is the stable project identity, even if its credential
  // is later revoked. Existing space ACLs therefore need no destructive rewrite.
  function principal(device) {
    return stmt('SELECT identity FROM identity_devices WHERE device=?').get(device)?.identity ?? device
  }
  function spaces(project) {
    return stmt('SELECT info FROM spaces WHERE project=?')
      .all(project)
      .map((row) => JSON.parse(row.info))
  }
  function spaceRecords(project) {
    return stmt('SELECT creator, info FROM spaces WHERE project=?')
      .all(project)
      .map(({ creator, info }) => ({ creator, space: JSON.parse(info) }))
  }
  function visibleSpaces(records, user) {
    const actor = principal(user.id)
    return records
      .filter((r) => allowed(r.space, actor))
      .map(({ creator, space }) => ({
        ...space,
        refs: space.refs ?? [],
        canEditRefs: !!user.admin || creator === actor,
        supportsExpectedRefs: true,
      }))
  }
  function git(project) {
    const row = stmt('SELECT remote, branch FROM project_git WHERE project=?').get(project)
    return row ? { ...row } : null
  }
  function publishGit(user, value) {
    fail(user.admin, 403, 'forbidden')
    const input = sharedGit(value)
    if (input) {
      stmt('INSERT OR REPLACE INTO project_git VALUES (?,?,?)').run(user.project, input.remote, input.branch)
    } else {
      stmt('DELETE FROM project_git WHERE project=?').run(user.project)
    }
    return input
  }
  function limitSpaces(project) {
    const { bytes } = stmt('SELECT SUM(length(CAST(info AS BLOB))) AS bytes FROM spaces WHERE project=?').get(
      project,
    )
    fail(bytes <= 1024 * 1024, 409, 'project_full')
  }
  function publishRefs(user, id, value, expectedRefs) {
    fail(isId(id))
    return tx(() => {
      const row = stmt('SELECT creator, info FROM spaces WHERE project=? AND id=?').get(user.project, id)
      fail(row && (user.admin || principal(user.id) === row.creator), 403, 'refs_forbidden')
      const space = JSON.parse(row.info)
      fail(allowed(space, principal(user.id)), 403, 'refs_forbidden')
      // Legacy clients may omit the baseline. An explicit empty list
      // instead means that the editor saw no shared paths when it opened.
      if (expectedRefs !== undefined)
        fail(
          JSON.stringify(space.refs ?? []) === JSON.stringify(sharedRefs(expectedRefs)),
          409,
          'refs_changed',
        )
      space.refs = sharedRefs(value)
      stmt('UPDATE spaces SET info=? WHERE project=? AND id=?').run(JSON.stringify(space), user.project, id)
      limitSpaces(user.project)
      return space.refs
    })
  }
  function getSpace(project, id) {
    const row = stmt('SELECT info FROM spaces WHERE project=? AND id=?').get(project, id)
    return row && JSON.parse(row.info)
  }
  function addSpace(user, input) {
    const actor = principal(user.id)
    const space = normalizeSpace(input, actor)
    const insert = () => {
      if (space.memberIds) {
        const active = new Map(members(user.project).map((m) => [m.id, m.identityId]))
        const ids = new Set(active.values())
        space.memberIds = [...new Set(space.memberIds.map((id) => active.get(id) ?? id))]
        fail(space.memberIds.every((id) => ids.has(id)))
      }
      const existing = getSpace(user.project, space.id)
      if (existing) {
        delete existing.refs
        fail(JSON.stringify(space) === JSON.stringify(existing), 409, 'space_exists')
        return false
      }
      const current = spaces(user.project)
      // Two members may submit the same name before either directory is
      // refreshed. Only compare visible names, never reveal a hidden space.
      fail(!current.some((s) => allowed(s, actor) && s.name === space.name), 409, 'space_name_exists')
      fail(current.length < 96, 409, 'project_full')
      stmt('INSERT INTO spaces VALUES (?,?,?,?)').run(user.project, space.id, actor, JSON.stringify(space))
      limitSpaces(user.project)
      return true
    }
    return db.isTransaction ? insert() : tx(insert)
  }
  function labelDevice(user, input) {
    const value = label(input.label, 40, true)
    fail(!/[\u202a-\u202e\u2066-\u2069]/u.test(value))
    fail(input.memberId === user.id, 403, 'forbidden')
    if (value)
      stmt(
        'INSERT INTO device_labels VALUES(?,?) ON CONFLICT(member) DO UPDATE SET label=excluded.label',
      ).run(user.id, value)
    else stmt('DELETE FROM device_labels WHERE member=?').run(user.id)
    return { deviceLabel: value }
  }
  // Display grouping only. All routing and access decisions still use member IDs.
  // Codes are bound to two current enrollments and do not survive a restart.
  const pending = new Map()
  function clearPairings(id) {
    const now = Date.now()
    for (const [issuer, item] of pending)
      if (issuer === id || item.target === id || item.expires <= now) pending.delete(issuer)
  }
  function unlink(id) {
    const row = stmt('DELETE FROM member_people WHERE member=? RETURNING person').get(id)
    if (!row) return
    const group = stmt('SELECT member FROM member_people WHERE person=?').all(row.person)
    if (group.length === 1) {
      stmt('DELETE FROM member_people WHERE person=?').run(row.person)
      clearPairings(group[0].member)
    }
  }
  function linkDevice(user, input) {
    const { mode, targetId, code } = input
    fail(input.memberId === user.id, 403, 'forbidden')
    if (mode === 'cancel') {
      pending.delete(user.id)
      return { ok: true }
    }
    if (mode === 'unlink') {
      tx(() => unlink(user.id))
      clearPairings(user.id)
      return { ok: true, changed: true }
    }
    fail((mode === 'create' || mode === 'accept') && isId(targetId) && targetId !== user.id)
    const people = members(user.project)
    const here = people.find((m) => m.id === user.id)
    const other = people.find((m) => m.id === targetId)
    fail(here && other, 404, 'unknown_member')
    if (mode === 'create') {
      fail(!other.personId, 409, 'already_linked')
      const value = randomBytes(12).toString('base64url')
      const expires = Date.now() + 300000
      pending.set(user.id, { target: targetId, hash: digest(value), expires, attempts: 0 })
      return { ok: true, code: value, expires }
    }
    const request = pending.get(targetId)
    fail(request?.target === user.id && request.expires > Date.now(), 400, 'invalid_pairing')
    if (typeof code !== 'string' || code.length !== 16 || digest(code) !== request.hash) {
      if (++request.attempts >= 5) pending.delete(targetId)
      fail(false, 400, 'invalid_pairing')
    }
    fail(!here.personId, 409, 'already_linked')
    tx(() => {
      const person = other.personId || randomUUID()
      const add = stmt('INSERT INTO member_people VALUES(?,?)')
      if (!other.personId) add.run(other.id, person)
      add.run(user.id, person)
    })
    clearPairings(user.id)
    clearPairings(other.id)
    return { ok: true, changed: true }
  }
  // Both participants must prove their own project credentials. An offer is
  // deliberately volatile. Until acceptance the original administrator stays in charge.
  const offers = new Map()
  function pendingTransfer(project, member) {
    const offer = offers.get(project)
    if (!offer) return
    if (offer.expires <= Date.now()) {
      offers.delete(project)
      return
    }
    if (member === offer.from || member === offer.to) return offer
  }
  function transferAdmin(user, input) {
    const { id, mode, targetId } = input
    const project = user.project
    fail(input.memberId === user.id, 403, 'forbidden')
    const current = pendingTransfer(project, user.id)
    if (mode === 'offer') {
      fail(user.admin, 403, 'forbidden')
      fail(!offers.has(project), 409, 'transfer_pending')
      fail(isId(targetId) && targetId !== user.id)
      fail(
        members(project).some((m) => m.id === targetId && !m.isAdmin),
        404,
        'unknown_member',
      )
      const offer = { id: randomUUID(), from: user.id, to: targetId, expires: Date.now() + 600000 }
      offers.set(project, offer)
      return { ok: true }
    }
    fail(current && current.id === id, 409, 'transfer_inactive')
    if (mode === 'cancel') fail(user.id === current.from && user.admin, 403, 'forbidden')
    else {
      fail(mode === 'decline' || mode === 'accept')
      fail(user.id === current.to && !user.admin, 403, 'forbidden')
      if (mode === 'accept')
        tx(() => {
          const team = members(project)
          const from = team.find((m) => m.id === current.from && m.isAdmin)
          const to = team.find((m) => m.id === current.to && !m.isAdmin)
          fail(from && to, 409, 'transfer_inactive')
          setRole(project, to.identityId, true)
          setRole(project, from.identityId, false)
          invalidateInvites(project)
        })
    }
    offers.delete(project)
    return { ok: true }
  }
  function expireInvitations(now) {
    for (const [project, offer] of offers) if (offer.expires <= now) offers.delete(project)
    clearPairings()
    stmt('DELETE FROM identity_codes WHERE expires<=?').run(now)
    stmt('DELETE FROM invites WHERE expires <= ?').run(now)
    stmt(`UPDATE invitation_records SET closed=expires, result='expired', digest=NULL
      WHERE closed IS NULL AND expires<=?`).run(now)
    // On downgrade a legacy relay can redeem an invite without writing history.
    stmt(`UPDATE invitation_records SET closed=?,result='inactive',digest=NULL
      WHERE closed IS NULL AND NOT EXISTS(SELECT 1 FROM invites WHERE hash=digest)`).run(now)
    stmt('DELETE FROM invitation_records WHERE closed <= ?').run(now - 30 * 86400000)
  }
  function issue(user) {
    const expires = Date.now() + 86_400_000
    fail(
      stmt('SELECT COUNT(*) AS n FROM invites WHERE project=?').get(user.project).n < 128,
      409,
      'too_many_invites',
    )
    const token = secret()
    const hash = digest(token)
    stmt('INSERT INTO invites VALUES (?,?,?)').run(hash, user.project, expires)
    stmt('INSERT INTO invitation_records(id,project,digest,hint,expires) VALUES(?,?,?,?,?)').run(
      randomUUID(),
      user.project,
      hash,
      token.slice(-4),
      expires,
    )
    return token
  }
  function invite(user) {
    fail(user.admin, 403, 'forbidden')
    const create = () => {
      stmt('DELETE FROM invites WHERE project=? AND expires<=?').run(user.project, Date.now())
      return issue(user)
    }
    return db.isTransaction ? create() : tx(create)
  }
  function listInvites(user) {
    fail(user.admin, 403, 'forbidden')
    const now = Date.now()
    const invites = stmt(`SELECT r.id,r.hint,r.expires,r.closed,r.recipient AS memberId,
      m.owner,m.token_hash IS NULL AND r.recipient IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM identity_devices d JOIN members device ON device.id=d.device
        WHERE d.identity=r.recipient AND device.token_hash IS NOT NULL
      ) AS removed,
      CASE WHEN r.closed IS NOT NULL THEN r.result
        WHEN r.expires<=? THEN 'expired'
        WHEN i.hash IS NULL THEN 'inactive' ELSE 'pending' END AS status
      FROM invitation_records r LEFT JOIN invites i ON i.hash=r.digest
      LEFT JOIN members m ON m.id=r.recipient AND m.project=r.project
      WHERE r.project=? AND coalesce(r.closed,r.expires)>?
      ORDER BY (status='pending') DESC, coalesce(r.closed,r.expires) DESC,r.rowid DESC LIMIT 148`).all(
      now,
      user.project,
      now - 30 * 86400000,
    )
    return {
      invites: invites
        .filter((r) => r.status === 'pending')
        .concat(invites.filter((r) => r.status !== 'pending').slice(0, 20)),
    }
  }
  function cancelInvite(user, id, replace) {
    fail(user.admin, 403, 'forbidden')
    fail(isId(id))
    return tx(() => {
      const now = Date.now()
      const row = stmt(
        'SELECT digest FROM invitation_records WHERE id=? AND project=? AND closed IS NULL',
      ).get(id, user.project)
      fail(
        row &&
          stmt('DELETE FROM invites WHERE project=? AND hash=? AND expires>?').run(
            user.project,
            row.digest,
            now,
          ).changes,
        409,
        'invite_inactive',
      )
      stmt("UPDATE invitation_records SET closed=?,result='revoked',digest=NULL WHERE id=?").run(now, id)
      return replace ? { invite: invite(user) } : { ok: true }
    })
  }
  function enrollment(member, name, owner, token) {
    return {
      projectId: member.project,
      memberId: member.id,
      identityId: principal(member.id),
      isAdmin: member.admin,
      name,
      owner,
      token,
      spaces: visibleSpaces(spaceRecords(member.project), member),
      git: git(member.project),
    }
  }
  function create(input) {
    return tx(() => {
      const { projectId: project, spaces: initial = [] } = input
      fail(isId(project) && Array.isArray(initial) && initial.length <= 96)
      const admin = { id: randomUUID(), project, admin: true }
      const name = label(input.name),
        owner = label(input.owner)
      const supplied = input.adminTokenHash !== undefined
      if (supplied)
        fail(typeof input.adminTokenHash === 'string' && /^[a-f0-9]{64}$/.test(input.adminTokenHash))
      const token = supplied ? undefined : secret()
      fail(
        stmt('INSERT OR IGNORE INTO projects VALUES (?,?)').run(project, name).changes,
        409,
        'project_exists',
      )
      stmt('INSERT INTO members VALUES (?,?,?,1,?)').run(
        admin.id,
        owner,
        project,
        supplied ? input.adminTokenHash : digest(token),
      )
      for (const space of initial) addSpace(admin, space)
      // The new gateway requests an invitation only after committing the
      // administrator locally. Older clients still expect one in this response.
      if (supplied) return { ...enrollment(admin, name, owner), clientCredential: true }
      return { ...enrollment(admin, name, owner, token), invite: invite(admin) }
    })
  }
  function resumeProject(user, input) {
    fail(user.admin && user.project === input.projectId, 403, 'forbidden')
    const { name } = stmt('SELECT name FROM projects WHERE id=?').get(user.project)
    fail(user.owner === input.owner && name === input.name, 403, 'forbidden')
    fail(Array.isArray(input.spaces) && input.spaces.length <= 96)
    return tx(() => {
      // A local space may have been created while confirmation was pending.
      // Verify existing definitions and add only missing ones, atomically.
      for (const space of input.spaces) addSpace(user, space)
      return enrollment({ ...user, admin: true }, name, user.owner)
    })
  }
  // Only reveal the target identifier to the holder of a valid, unspent
  // invitation. No team details or local profile list need to be exchanged.
  function checkInvite(input) {
    if (isDeviceCode(input.invite)) {
      const { project, kind } = lookupCode(input.invite)
      return { projectId: project, kind: kind === 'assist' ? 'recover' : kind }
    }
    fail(isId(input.invite), 403, 'invalid_invite')
    const invitation = stmt('SELECT project FROM invites WHERE hash=? AND expires>?').get(
      digest(input.invite),
      Date.now(),
    )
    fail(invitation, 403, 'invalid_invite')
    return { projectId: invitation.project }
  }
  function join(input) {
    if (isDeviceCode(input.invite)) return enrollDevice(input)
    return tx(() => {
      const owner = label(input.owner)
      const supplied = input.memberTokenHash !== undefined
      if (supplied)
        fail(typeof input.memberTokenHash === 'string' && /^[a-f0-9]{64}$/.test(input.memberTokenHash))
      const token = supplied ? undefined : secret()
      fail(isId(input.invite), 403, 'invalid_invite')
      const invitation = stmt('DELETE FROM invites WHERE hash=? AND expires>? RETURNING project').get(
        digest(input.invite),
        Date.now(),
      )
      fail(invitation, 403, 'invalid_invite')
      const project = invitation.project
      // Recheck inside the transaction. A mismatch must not spend this code.
      fail(input.projectId === undefined || input.projectId === project, 403, 'invalid_invite')
      const user = { id: randomUUID(), project, admin: false }
      fail(members(project).length < 64, 409, 'project_full')
      stmt('INSERT INTO members VALUES (?,?,?,0,?)').run(
        user.id,
        owner,
        project,
        supplied ? input.memberTokenHash : digest(token),
      )
      stmt(
        "UPDATE invitation_records SET closed=?, result='used', recipient=?, digest=NULL WHERE digest=? AND project=?",
      ).run(Date.now(), user.id, digest(input.invite), project)
      return enrollment(user, stmt('SELECT name FROM projects WHERE id=?').get(project).name, owner, token)
    })
  }
  function authenticate(token) {
    fail(isId(token), 401, 'unauthorized')
    const user = stmt('SELECT id, project, owner, is_admin AS admin FROM members WHERE token_hash=?').get(
      digest(token),
    )
    fail(user, 401, 'unauthorized')
    return user
  }
  // Pairing and recovery are distinct capabilities, never ordinary invitations.
  const isDeviceCode = (value) => typeof value === 'string' && /^k[drh]1_[a-zA-Z0-9_-]{43}$/.test(value)
  function lookupCode(value) {
    const code = stmt(`SELECT c.identity,c.kind,m.project,m.owner,m.is_admin
      FROM identity_codes c JOIN members m ON c.identity=m.id
      WHERE c.hash=? AND c.expires>?`).get(digest(value), Date.now())
    fail(code, 403, 'invalid_device_code')
    return code
  }
  function clearContact(id) {
    stmt(
      "DELETE FROM identity_codes WHERE kind='assist' AND (identity=? OR identity IN (SELECT identity FROM recovery_contacts WHERE guardian=?))",
    ).run(id, id)
    stmt('DELETE FROM recovery_contacts WHERE identity=? OR guardian=?').run(id, id)
  }
  function contactList(project) {
    return new Map(
      stmt(
        'SELECT c.identity,c.guardian FROM recovery_contacts c JOIN members m ON m.id=c.identity WHERE m.project=?',
      )
        .all(project)
        .map((row) => [row.identity, row.guardian]),
    )
  }
  function setRole(project, identity, admin) {
    clearContact(identity)
    stmt(`UPDATE members SET is_admin=? WHERE project=? AND
      (id=? OR id IN (SELECT device FROM identity_devices WHERE identity=?))`).run(
      +admin,
      project,
      identity,
      identity,
    )
    // A pending pairing or backup must not silently gain new privileges.
    if (admin) stmt('DELETE FROM identity_codes WHERE identity=?').run(identity)
    stmt("DELETE FROM identity_codes WHERE identity=? AND kind='pair'").run(identity)
  }
  function invalidateInvites(project) {
    const now = Date.now()
    stmt(
      "UPDATE invitation_records SET result=CASE WHEN expires<=? THEN 'expired' ELSE 'revoked' END, closed=min(expires,?), digest=NULL WHERE project=? AND closed IS NULL",
    ).run(now, now, project)
    stmt('DELETE FROM invites WHERE project=?').run(project)
  }
  function retire(devices) {
    for (const id of devices) {
      stmt("DELETE FROM identity_codes WHERE issuer=? AND kind='assist'").run(id)
      stmt('UPDATE members SET token_hash=NULL WHERE id=?').run(id)
      stmt('UPDATE agents SET info=NULL WHERE member=?').run(id)
      stmt('DELETE FROM device_labels WHERE member=?').run(id)
      unlink(id)
    }
  }
  function invalidatePending(project, devices) {
    for (const id of devices) clearPairings(id)
    const offer = offers.get(project)
    if (offer && (devices.includes(offer.from) || devices.includes(offer.to))) offers.delete(project)
  }
  function identity(user, input) {
    const { mode, memberId, targetId } = input
    const project = user.project
    fail(memberId === user.id, 403, 'forbidden')
    const result = tx(() => {
      const team = members(project)
      const me = team.find((m) => m.id === user.id)
      fail(me, 403, 'forbidden')
      const own = me.identityId
      if (mode === 'pair' || mode === 'recover') {
        fail(mode !== 'pair' || team.length < 64, 409, 'project_full')
        fail(!me.isAdmin || input.confirmAdmin === true, 409, 'confirm_admin')
        const code = (mode === 'pair' ? 'kd1_' : 'kr1_') + secret()
        const expires = Date.now() + (mode === 'pair' ? 300000 : 365 * 86400000)
        stmt('INSERT OR REPLACE INTO identity_codes VALUES(?,?,?,?,?)').run(
          own,
          mode,
          me.id,
          digest(code),
          expires,
        )
        return { ok: true, code, expires }
      }
      if (mode === 'cancelPair' || mode === 'cancelRecovery') {
        stmt('DELETE FROM identity_codes WHERE identity=? AND kind=?').run(
          own,
          mode === 'cancelPair' ? 'pair' : 'recover',
        )
        return { ok: true }
      }
      if (mode === 'status') {
        const rows = stmt('SELECT kind,expires FROM identity_codes WHERE identity=? AND expires>?').all(
          own,
          Date.now(),
        )
        return {
          ok: true,
          guardian: contactList(project).get(own),
          ...Object.fromEntries(rows.map((r) => [r.kind, r.expires])),
        }
      }
      if (mode === 'untrust') {
        stmt('DELETE FROM recovery_contacts WHERE identity=?').run(own)
        stmt("DELETE FROM identity_codes WHERE identity=? AND kind='assist'").run(own)
        return { ok: true, contactsChanged: true }
      }
      fail(isId(targetId))
      const target = team.find((m) => m.id === targetId)
      fail(target, 404, 'unknown_member')
      const key = target.identityId
      fail(input.identityId === key, 409, 'identity_changed')
      const devices = team.filter((m) => m.identityId === key).map((m) => m.id)
      if (mode === 'trust') {
        fail(own !== key && target.isAdmin, 403, 'forbidden')
        stmt("DELETE FROM identity_codes WHERE identity=? AND kind='assist'").run(own)
        stmt('INSERT OR REPLACE INTO recovery_contacts VALUES(?,?)').run(own, key)
        return { ok: true, contactsChanged: true }
      }
      if (mode === 'assist') {
        fail(me.isAdmin && own !== key && contactList(project).get(key) === own, 403, 'forbidden')
        const code = 'kh1_' + secret()
        const expires = Date.now() + 300000
        stmt("INSERT OR REPLACE INTO identity_codes VALUES(?,'assist',?,?,?)").run(
          key,
          me.id,
          digest(code),
          expires,
        )
        return { ok: true, code, expires }
      }
      if (mode === 'promote' || mode === 'demote') {
        fail(me.isAdmin, 403, 'forbidden')
        fail(target.isAdmin === (mode === 'demote'), 409, 'identity_changed')
        if (mode === 'demote') {
          fail(
            team.some((m) => m.identityId !== key && m.isAdmin),
            409,
            'last_admin',
          )
          invalidateInvites(project)
        }
        setRole(project, key, mode === 'promote')
        return { ok: true, roleChanged: true }
      }
      fail(mode === 'removeDevice' || mode === 'removeMember')
      if (mode === 'removeDevice') {
        fail(target.id !== me.id && (own === key || (me.isAdmin && !target.isAdmin)), 403, 'forbidden')
        fail(devices.length > 1, 409, 'last_device')
      } else {
        fail(me.isAdmin && !target.isAdmin && own !== key, 403, 'forbidden')
      }
      const removed = mode === 'removeDevice' ? [target.id] : devices
      retire(removed)
      if (mode === 'removeMember') clearContact(key)
      // A removed device may have copied a recovery secret.
      stmt('DELETE FROM identity_codes WHERE identity=?').run(key)
      if (target.isAdmin) invalidateInvites(project)
      return { ok: true, removed }
    })
    if (result.roleChanged) offers.delete(project)
    if (result.removed) invalidatePending(project, result.removed)
    return result
  }
  function enrollDevice(input) {
    const result = tx(() => {
      const { identity, kind, project, owner, is_admin } = lookupCode(input.invite)
      fail(
        input.intent === (kind === 'assist' ? 'recover' : kind) && input.projectId === project,
        403,
        'invalid_device_code',
      )
      fail(typeof input.memberTokenHash === 'string' && /^[a-f0-9]{64}$/.test(input.memberTokenHash))
      const team = members(project)
      const previous = team.filter((m) => m.identityId === identity).map((m) => m.id)
      fail(previous.length, 403, 'invalid_device_code')
      const removed = kind !== 'pair' ? previous : []
      fail(team.length - removed.length < 64, 409, 'project_full')
      if (removed.length) {
        clearContact(identity)
        retire(removed)
        stmt('DELETE FROM identity_codes WHERE identity=?').run(identity)
        if (is_admin) invalidateInvites(project)
      } else stmt("DELETE FROM identity_codes WHERE identity=? AND kind='pair'").run(identity)
      const id = randomUUID()
      stmt('INSERT INTO members VALUES(?,?,?,?,?)').run(id, owner, project, is_admin, input.memberTokenHash)
      stmt('INSERT INTO identity_devices VALUES(?,?)').run(id, identity)
      if (input.deviceLabel) labelDevice({ id }, { memberId: id, label: input.deviceLabel })
      return {
        ...enrollment(
          { id, project, admin: !!is_admin },
          stmt('SELECT name FROM projects WHERE id=?').get(project).name,
          owner,
        ),
        removed,
      }
    })
    invalidatePending(result.projectId, result.removed)
    return result
  }
  // The old endpoint historically removed a single enrollment. Never let
  // an old client accidentally remove every computer belonging to one person.
  function revoke(user, id) {
    fail(user.admin && id !== user.id, 403, 'forbidden')
    fail(isId(id))
    const team = members(user.project)
    const target = team.find((m) => m.id === id && !m.isAdmin)
    fail(target, 404, 'unknown_member')
    const identityId = target.identityId
    const mode = team.some((m) => m.id !== id && m.identityId === identityId)
      ? 'removeDevice'
      : 'removeMember'
    identity(user, { memberId: user.id, targetId: id, identityId, mode })
  }
  function claimHandoff(user, { endpoint, slot, holder }) {
    const key = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
    fail(isId(endpoint) && key(slot) && key(holder))
    return tx(() => {
      fail(
        stmt('SELECT 1 FROM agents WHERE project=? AND member=? AND id=? AND info IS NOT NULL').get(
          user.project,
          user.id,
          endpoint,
        ),
        403,
        'handoff_owner',
      )
      const id = digest(JSON.stringify([endpoint, slot]))
      const owner = digest(holder)
      const existing = stmt('SELECT holder FROM handoff_owners WHERE member=? AND slot=?').get(user.id, id)
      if (existing) fail(existing.holder === owner, 409, 'handoff_taken')
      else {
        stmt('INSERT INTO handoff_owners(member,slot,holder) VALUES(?,?,?)').run(user.id, id, owner)
      }
      return { ok: true, slot }
    })
  }

  function register(user, agents, previous) {
    fail(Array.isArray(agents) && agents.length <= 48)
    const known = new Map(spaces(user.project).map((s) => [s.id, s]))
    const identities = new Set()
    const online = new Set()
    const reserved = stmt('SELECT id FROM human_endpoints WHERE member=?').get(user.id)?.id
    let human
    const sanitized = agents.map((a) => {
      fail(isId(a?.id) && !identities.has(a.id))
      identities.add(a.id)
      fail(Array.isArray(a.spaceIds) && a.spaceIds.length <= 96 && a.spaceIds.every(isId))
      const spaceIds = [...new Set(a.spaceIds)]
      fail(
        spaceIds.every((id) => allowed(known.get(id), principal(user.id))),
        403,
        'invalid_space',
      )
      const host = label(a.host ?? '', 128, true) === 'Human' ? 'Human' : 'Other'
      const paused = host !== 'Human' && a.paused === true
      if (!paused && a.online === true) online.add(a.id)
      if (host === 'Human') {
        fail(!human && (!reserved || reserved === a.id), 409, 'identity_conflict')
        // Do not allow an existing agent ID to be promoted into a human address.
        if (!reserved)
          fail(
            !stmt('SELECT 1 FROM agents WHERE project=? AND id=?').get(user.project, a.id),
            409,
            'identity_conflict',
          )
        human = a.id
      } else fail(a.id !== reserved, 409, 'identity_conflict')
      return {
        id: a.id,
        name: host === 'Human' ? user.owner : label(a.name),
        host,
        ...(paused ? { paused: true } : {}),
        role: host === 'Human' ? '项目成员' : label(a.role ?? '', 2048, true),
        spaceIds,
      }
    })
    // Only profile fields are durable. A change to live presence alone does
    // not rewrite every address, or change a previously reserved identity.
    const profile = JSON.stringify(sanitized)
    if (profile === previous) return { online, profile }
    tx(() => {
      if (human && !reserved)
        stmt('INSERT INTO human_endpoints VALUES (?,?,?)').run(user.id, user.project, human)
      // Reserve withdrawn IDs. Delayed messages must never drift to another owner.
      stmt('UPDATE agents SET info=NULL WHERE member=?').run(user.id)
      const assign = stmt(`INSERT INTO agents VALUES (?,?,?,?)
        ON CONFLICT(project, id) DO UPDATE SET info=excluded.info WHERE member=excluded.member`)
      for (const a of sanitized) {
        fail(assign.run(user.project, a.id, user.id, JSON.stringify(a)).changes, 409, 'identity_conflict')
      }
      const { n, bytes } = stmt(`SELECT COUNT(*) AS n, SUM(length(CAST(info AS BLOB))) AS bytes
        FROM agents WHERE project=? AND info IS NOT NULL`).get(user.project)
      fail(n <= 384 && bytes <= 512 * 1024, 409, 'project_full')
    })
    return { online, profile }
  }

  function agents(project) {
    return stmt('SELECT member, info FROM agents WHERE project=? AND info IS NOT NULL')
      .all(project)
      .map(({ member, info }) => {
        const row = JSON.parse(info)
        return { ...row, memberId: member, host: row.host === 'Human' ? 'Human' : 'Other' }
      })
  }

  function destination(user, { from, to, spaceId, message, type }) {
    fail(isId(from) && isId(to) && isId(spaceId) && from !== to)
    if (message)
      fail(
        (message.from == null || message.from === from) &&
          (message.to == null || message.to === '*' || message.to === to) &&
          (message.spaceId == null || message.spaceId === spaceId),
        403,
        'not_routable',
      )
    const space = getSpace(user.project, spaceId)
    const get = stmt('SELECT member, info FROM agents WHERE project=? AND id=? AND info IS NOT NULL')
    const sender = get.get(user.project, from),
      target = get.get(user.project, to)
    const senderInfo = sender && JSON.parse(sender.info)
    fail(
      sender?.member === user.id &&
        target &&
        target.member !== user.id &&
        ((!message && type !== 'message') || !senderInfo.paused) &&
        allowed(space, principal(user.id)) &&
        allowed(space, principal(target.member)) &&
        senderInfo.spaceIds.includes(spaceId) &&
        JSON.parse(target.info).spaceIds.includes(spaceId),
      403,
      'not_routable',
    )
    return target.member
  }

  function ready() {
    try {
      // Resolve the tables used by routing without enumerating any identities.
      stmt('SELECT id FROM projects LIMIT 1').get()
      stmt('SELECT id FROM agents LIMIT 1').get()
      stmt(
        'SELECT m.id,l.label,p.person FROM members m LEFT JOIN device_labels l ON m.id=l.member LEFT JOIN member_people p ON p.member=m.id LIMIT 1',
      ).get()
      stmt('SELECT id FROM invitation_records LIMIT 1').get()
      stmt('SELECT expires FROM invites LIMIT 1').get()
      stmt('SELECT id FROM spaces LIMIT 1').get()
      return true
    } catch {
      return false
    }
  }
  function stats() {
    return stmt(`SELECT
      (SELECT count(*) FROM projects) AS projects,
      (SELECT count(DISTINCT COALESCE(i.identity,m.id)) FROM members m LEFT JOIN identity_devices i ON m.id=i.device WHERE m.token_hash IS NOT NULL) AS members,
      (SELECT count(*) FROM agents WHERE info IS NOT NULL AND json_extract(info,'$.host')!='Human') AS agents,
      (SELECT count(*) FROM invites WHERE expires>?) AS pendingInvites`).get(Date.now())
  }
  return {
    ready,
    stats,
    maintain: () => tx(() => expireInvitations(Date.now())),
    create,
    resumeProject,
    membership(user) {
      return enrollment(
        { ...user, admin: !!user.admin },
        stmt('SELECT name FROM projects WHERE id=?').get(user.project).name,
        user.owner,
      )
    },
    checkInvite,
    listInvites,
    cancelInvite,
    labelDevice,
    linkDevice,
    contactList,
    identity,
    pendingTransfer,
    transferAdmin,
    join,
    authenticate,
    members,
    invite,
    revoke,
    addSpace,
    spaceRecords,
    visibleSpaces,
    git,
    publishGit,
    publishRefs,
    register,
    claimHandoff,
    agents,
    destination,
    close: () => db.close(),
  }
}
