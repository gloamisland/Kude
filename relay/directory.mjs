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
    return stmt('SELECT id, owner, is_admin FROM members WHERE project=? AND token_hash IS NOT NULL')
      .all(project)
      .map(({ id, owner, is_admin }) => ({ id, owner, isAdmin: !!is_admin }))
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
    return records
      .filter((r) => allowed(r.space, user.id))
      .map(({ creator, space }) => ({
        ...space,
        refs: space.refs ?? [],
        canEditRefs: !!user.admin || creator === user.id,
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
      fail(row && (user.admin || user.id === row.creator), 403, 'refs_forbidden')
      const space = JSON.parse(row.info)
      fail(allowed(space, user.id), 403, 'refs_forbidden')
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
    const space = normalizeSpace(input, user.id)
    const insert = () => {
      const existing = getSpace(user.project, space.id)
      if (existing) {
        delete existing.refs
        fail(JSON.stringify(space) === JSON.stringify(existing), 409, 'space_exists')
        return false
      }
      const current = spaces(user.project)
      // Two members may submit the same name before either directory is
      // refreshed. Only compare visible names, never reveal a hidden space.
      fail(!current.some((s) => allowed(s, user.id) && s.name === space.name), 409, 'space_name_exists')
      fail(current.length < 96, 409, 'project_full')
      if (space.memberIds) {
        const ids = new Set(members(user.project).map((m) => m.id))
        fail(space.memberIds.every((id) => ids.has(id)))
      }
      stmt('INSERT INTO spaces VALUES (?,?,?,?)').run(user.project, space.id, user.id, JSON.stringify(space))
      limitSpaces(user.project)
      return true
    }
    return db.isTransaction ? insert() : tx(insert)
  }
  function invite(user) {
    fail(user.admin, 403, 'forbidden')
    stmt('DELETE FROM invites WHERE expires <= ?').run(Date.now())
    fail(
      stmt('SELECT COUNT(*) AS n FROM invites WHERE project=?').get(user.project).n < 128,
      409,
      'too_many_invites',
    )
    const token = secret()
    stmt('INSERT INTO invites VALUES (?,?,?)').run(digest(token), user.project, Date.now() + 86_400_000)
    return token
  }
  function enrollment(member, name, owner, token) {
    return {
      projectId: member.project,
      memberId: member.id,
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
    fail(isId(input.invite), 403, 'invalid_invite')
    const invitation = stmt('SELECT project FROM invites WHERE hash=? AND expires>?').get(
      digest(input.invite),
      Date.now(),
    )
    fail(invitation, 403, 'invalid_invite')
    return { projectId: invitation.project }
  }
  function join(input) {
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
  function revoke(user, id) {
    fail(user.admin && id !== user.id, 403, 'forbidden')
    fail(isId(id))
    tx(() => {
      const removed = stmt('UPDATE members SET token_hash=NULL WHERE project=? AND id=? AND is_admin=0').run(
        user.project,
        id,
      )
      fail(removed.changes, 404, 'unknown_member')
      stmt('UPDATE agents SET info=NULL WHERE member=?').run(id)
    })
  }

  function register(user, agents) {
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
        spaceIds.every((id) => allowed(known.get(id), user.id)),
        403,
        'invalid_space',
      )
      const host = label(a.host ?? '', 128, true)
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
    return online
  }

  function agents(project) {
    return stmt('SELECT member, info FROM agents WHERE project=? AND info IS NOT NULL')
      .all(project)
      .map(({ member, info }) => ({ ...JSON.parse(info), memberId: member }))
  }

  function destination(user, { from, to, spaceId, message }) {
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
        (!message || !senderInfo.paused) &&
        allowed(space, user.id) &&
        allowed(space, target.member) &&
        senderInfo.spaceIds.includes(spaceId) &&
        JSON.parse(target.info).spaceIds.includes(spaceId),
      403,
      'not_routable',
    )
    return target.member
  }

  return {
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
    agents,
    destination,
    close: () => db.close(),
  }
}
