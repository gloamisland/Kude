// Endpoint code only. The relay server never imports this module.
import { createHash, randomBytes } from 'node:crypto'
import nacl from 'tweetnacl'

const encode = (bytes) => Buffer.from(bytes).toString('base64url')
function decode(s, size) {
  if (typeof s !== 'string' || s.length > 126000) return
  const bytes = Buffer.from(s, 'base64url')
  if ((!size || bytes.length === size) && encode(bytes) === s) return bytes
}
const fingerprint = (key) => createHash('sha256').update(key).digest('hex')
const domain = 'kude/route/1'

export async function storedBox(store, credentials) {
  const { db, vault } = store
  const { projectId, memberId } = credentials
  const ids = [projectId, memberId]
  const saved = db
    .prepare('SELECT secret,strict_mode FROM relay_box_keys WHERE project=? AND device=?')
    .get(...ids)
  let secret
  if (saved) {
    const encoded = JSON.parse(saved.secret)
    secret = decode(vault ? await vault.open(encoded.sealed) : encoded, 32)
    if (!secret) throw Error('无法打开本机加密凭据')
  } else {
    secret = randomBytes(32)
    const encoded = vault ? { sealed: await vault.seal(encode(secret)) } : encode(secret)
    db.prepare('INSERT INTO relay_box_keys(project,device,secret) VALUES(?,?,?)').run(
      ...ids,
      JSON.stringify(encoded),
    )
  }
  return createBox(credentials, secret, db, !!saved?.strict_mode)
}

export function createBox({ projectId, memberId }, secret = randomBytes(32), db, strict = false) {
  const key = encode(nacl.box.keyPair.fromSecretKey(secret).publicKey)
  const ids = [projectId, memberId]
  const pins = new Map()
  const peers = new Map()
  if (db)
    for (const row of db
      .prepare('SELECT peer,public_key,verified FROM relay_box_pins WHERE project=? AND device=?')
      .all(...ids))
      pins.set(row.peer, { key: row.public_key, verified: !!row.verified })
  function update(members) {
    peers.clear()
    if (members.find((m) => m.id === memberId)?.boxKey !== key)
      throw Error('团队服务未确认本机加密密钥。请升级 Kude Relay，消息仍在本机。')
    return members.map(({ boxKey: k, ...m }) => {
      // Never trust a status or a verification result advertised by the relay.
      delete m.requireVerified
      delete m.fingerprint
      delete m.protection
      if (m.id === memberId)
        return { ...m, protection: 'self', fingerprint: fingerprint(key), requireVerified: strict }
      const pin = pins.get(m.id)
      if (pin) m.fingerprint = fingerprint(pin.key)
      if (!m.gatewayOnline) return { ...m, protection: 'offline' }
      const publicKey = decode(k, 32)
      if (!publicKey) return { ...m, protection: 'unsupported' }
      if (k === key || (pin && pin.key !== k) || !nacl.scalarMult(secret, publicKey).some(Boolean))
        return { ...m, protection: 'changed' }
      if (!pin) {
        db?.prepare('INSERT INTO relay_box_pins(project,device,peer,public_key) VALUES(?,?,?,?)').run(
          ...ids,
          m.id,
          k,
        )
        pins.set(m.id, { key: k, verified: false })
      }
      const blocked = strict && !pin?.verified
      if (!blocked) peers.set(m.id, publicKey)
      return {
        ...m,
        protection: pin?.verified ? 'verified' : blocked ? 'unverified' : 'ready',
        fingerprint: fingerprint(k),
      }
    })
  }
  return {
    key,
    update,
    allows: (id) => peers.has(id),
    control(d, members) {
      if (!db || d.memberId !== memberId) throw Error('请确认当前设备')
      if (d.mode === 'policy' && typeof d.strict === 'boolean') {
        db.prepare('UPDATE relay_box_keys SET strict_mode=? WHERE project=? AND device=?').run(
          +d.strict,
          ...ids,
        )
        strict = d.strict
      } else {
        const peer = members.find((m) => m.id === d.peer)
        const verify = d.mode === 'verify'
        if (
          (!verify && d.mode !== 'unverify') ||
          !peer?.gatewayOnline ||
          !(verify ? ['ready', 'unverified'] : ['verified']).includes(peer.protection) ||
          peer.fingerprint !== d.fingerprint
        )
          throw Error('设备已变化，请重新核对指纹')
        if (
          db
            .prepare(
              'UPDATE relay_box_pins SET verified=? WHERE project=? AND device=? AND peer=? AND public_key=?',
            )
            .run(+verify, ...ids, d.peer, pins.get(d.peer).key).changes !== 1
        )
          throw Error('未能保存设备状态')
        pins.get(d.peer).verified = verify
      }
    },
    seal(to, p) {
      if (!peers.has(to)) return
      const bytes = Buffer.from(JSON.stringify([domain, projectId, memberId, to, p]))
      const nonce = randomBytes(24)
      const encrypted = nacl.box(bytes, nonce, peers.get(to), secret)
      return {
        v: 1,
        from: p.from,
        to: p.to,
        type: p.type,
        spaceId: p.spaceId,
        box: encode(Buffer.concat([nonce, encrypted])),
      }
    },
    open(w) {
      if (w?.v !== 1 || w.projectId !== projectId || !peers.has(w.memberId)) return
      const bytes = decode(w.box)
      if (!bytes || bytes.length < 41) return
      const clear = nacl.box.open(bytes.subarray(24), bytes.subarray(0, 24), peers.get(w.memberId), secret)
      if (!clear) return
      let inner
      try {
        inner = JSON.parse(Buffer.from(clear).toString())
      } catch {
        return
      }
      if (
        !Array.isArray(inner) ||
        inner.length !== 5 ||
        inner[0] !== domain ||
        inner[1] !== projectId ||
        inner[2] !== w.memberId ||
        inner[3] !== memberId
      )
        return
      const p = inner[4]
      if (!p || ['from', 'to', 'spaceId', 'type'].some((k) => p[k] !== w[k])) return
      return { ...p, memberId: w.memberId, projectId }
    },
  }
}
