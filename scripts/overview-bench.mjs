// Synthetic local data, real SQLite schema. No user profile, host, network, or model.
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { strict as assert } from 'node:assert'
import { overview } from '../gateway/overview.mjs'
import { Store } from '../gateway/db.mjs'

const dir = await mkdtemp(join(tmpdir(), 'workspace-bench-'))
const db = new Store(dir)
try {
  const project = {
    id: 'p',
    humanId: 'me',
    agents: [{ id: 'front' }, { id: 'back' }],
    spaces: Array.from({ length: 100 }, (_, i) => ({ id: 's' + i })),
  }
  const insert = db.db.prepare('INSERT INTO messages VALUES(?,?,?)')
  const deliver = db.db.prepare('INSERT INTO deliveries VALUES(?,?,?,?)')
  let n = 0
  const put = (spaceId, kind, from, to, parentId = null) => {
    const id = 'm' + ++n
    insert.run(
      'p',
      id,
      JSON.stringify({
        id,
        spaceId,
        kind,
        from,
        to,
        parentId,
        body: '测试资料'.repeat(40),
        createdAt: n,
        status: 'read',
      }),
    )
    deliver.run('p', id, to === '*' ? 'me' : to, 'read')
    return id
  }
  db.tx(() => {
    for (let i = 0; i < 100; i++) {
      for (const { id } of project.spaces) {
        if (i % 5) put(id, 'post', 'back', '*')
        else {
          const q = put(id, 'ask', 'front', i === 0 ? 'me' : 'back')
          if (i % 10 === 5) put(id, 'reply', 'back', 'front', q)
        }
      }
    }
  })
  const samples = []
  for (let i = 0; i < 21; i++) {
    const start = performance.now()
    const { spaces } = overview({ db, project })
    const elapsed = performance.now() - start
    if (i) samples.push(elapsed)
    assert.equal(spaces.length, 100)
    assert.ok(
      spaces.every(
        (s) => s.mine === 1 && s.follow === 9 && s.items.length === 6 && s.last && s.answers.length === 3,
      ),
    )
  }
  samples.sort((a, b) => a - b)
  console.log(
    JSON.stringify({
      node: process.version,
      spaces: 100,
      messages: n,
      questions: 2000,
      answered: 1000,
      runs: samples.length,
      medianMs: +((samples[9] + samples[10]) / 2).toFixed(2),
      p95Ms: +samples[18].toFixed(2),
    }),
  )
} finally {
  db.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
}
