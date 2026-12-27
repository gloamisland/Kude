import { answerSQL } from './db.mjs'

// A local operator view. Never expose this union of identities through MCP.
// Scope first, rank compact row IDs only, then fetch bounded excerpts. The
// project history and the per-queue inbox both have independent display caps.
export function overview(runtime) {
  const { id, humanId, agents, spaces } = runtime.project
  if (runtime.status === 'unauthorized' || runtime.project.accessBlocked) throw Error('团队权限已撤销')
  const local = [humanId, ...agents.filter((a) => !a.sample).map((a) => a.id)]
  const db = runtime.db.db
  const visible = JSON.stringify(spaces.map((s) => s.id))
  const bySpace = new Map(
    spaces.map((s) => [s.id, { id: s.id, mine: 0, follow: 0, items: [], answers: [], last: null }]),
  )
  // Use the local arrival sequence, not a clock supplied by another device.
  const latest = db
    .prepare(
      `SELECT s.value AS spaceId, m.id, json_extract(m.data,'$.from') AS sender,
    json_extract(m.data,'$.createdAt') AS at, substr(json_extract(m.data,'$.body'),1,140) AS excerpt
    FROM json_each(?) s JOIN messages m ON m.rowid=(
      SELECT rowid FROM messages INDEXED BY message_space
      WHERE project=? AND json_extract(data,'$.spaceId')=s.value AND json_extract(data,'$.status') IS NOT 'cancelled'
        AND json_extract(data,'$.kind')='post' AND json_extract(data,'$.to')='*'
      ORDER BY rowid DESC LIMIT 1)`,
    )
    .all(visible, id)
  for (const { spaceId, ...last } of latest) bySpace.get(spaceId).last = last
  const rows = db
    .prepare(
      `
    WITH local AS (SELECT value FROM json_each($local)),
    scoped AS MATERIALIZED (
      SELECT m.rowid AS seq, json_extract(m.data,'$.spaceId') AS sid,
        CASE WHEN json_extract(m.data,'$.kind')='ask' THEN ${answerSQL('m', true)} END AS reply,
        CASE WHEN json_extract(m.data,'$.kind')='decision' THEN 0
          WHEN coalesce(json_extract(m.data,'$.ownerHelp'),json_extract(m.data,'$.acceptedBy'),json_extract(m.data,'$.to'))=$me THEN 1
          ELSE 2 END AS priority
      FROM messages m WHERE m.project=$pid AND json_extract(m.data,'$.spaceId') IN (SELECT value FROM json_each($visible))
        AND json_extract(m.data,'$.kind') IN ('decision','ask') AND (
          (json_extract(m.data,'$.kind')='decision' AND json_extract(m.data,'$.to')=$me AND json_extract(m.data,'$.status')='pending')
          OR (json_extract(m.data,'$.kind')='ask' AND json_extract(m.data,'$.status') IS NOT 'cancelled'
            AND (json_extract(m.data,'$.from') IN local OR json_extract(m.data,'$.to') IN local)
            AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.project=m.project AND d.id=m.id AND d.state='cancelled'))
        )
    ), ranked AS (
      SELECT seq,sid,priority,reply,
        row_number() OVER (PARTITION BY sid,reply IS NULL ORDER BY reply DESC,priority,seq DESC) AS n,
        sum(reply IS NULL AND priority<2) OVER (PARTITION BY sid) AS mine,
        sum(reply IS NULL AND priority=2) OVER (PARTITION BY sid) AS follow FROM scoped
    )
    SELECT r.sid, r.mine, r.follow, r.priority, m.id, json_extract(m.data,'$.from') AS sender,
      json_extract(m.data,'$.to') AS recipient, json_extract(m.data,'$.createdAt') AS at,
      json_extract(m.data,'$.ownerHelp') AS ownerHelp,
      json_extract(m.data,'$.acceptedBy') AS acceptedBy, substr(json_extract(m.data,'$.body'),1,160) AS excerpt,
      a.id AS answerId, json_extract(a.data,'$.from') AS author,
      json_extract(a.data,'$.createdAt') AS answeredAt, substr(json_extract(a.data,'$.body'),1,180) AS answer,
      json_extract(a.data,'$.attachment.name') AS file,
      CASE WHEN a.id IS NOT NULL THEN a.rowid!=${answerSQL()} END AS updated,
      d.state AS delivery, f.fetchedAt AS localFetchedAt, qd.state AS questionDelivery
    FROM ranked r JOIN messages m ON r.seq=m.rowid
    LEFT JOIN messages a ON a.rowid=r.reply
    LEFT JOIN deliveries d ON d.project=a.project AND d.id=a.id AND d.target=json_extract(m.data,'$.from')
    LEFT JOIN deliveries qd ON r.reply IS NULL AND qd.project=m.project AND qd.id=m.id
      AND qd.target=json_extract(m.data,'$.to')
    LEFT JOIN session_fetches f ON f.project=m.project AND f.id=coalesce(a.id,m.id)
      AND f.target=CASE WHEN a.id IS NULL THEN json_extract(m.data,'$.to') ELSE json_extract(m.data,'$.from') END
    WHERE r.n<=CASE WHEN r.reply IS NULL THEN 6 ELSE 3 END ORDER BY r.sid,r.n
  `,
    )
    .all({ pid: id, me: humanId, visible, local: JSON.stringify(local) })
  for (const {
    sid,
    mine,
    follow,
    priority,
    answerId,
    author,
    answeredAt,
    answer,
    file,
    updated,
    delivery,
    questionDelivery,
    localFetchedAt,
    ...item
  } of rows) {
    const summary = bySpace.get(sid)
    summary.mine = mine
    summary.follow = follow
    if (answerId) {
      summary.answers.push({
        id: item.id,
        sender: item.sender,
        recipient: item.recipient,
        question: item.excerpt,
        answerId,
        author,
        answeredAt,
        answer,
        file,
        updated: !!updated,
        delivery,
        ...(localFetchedAt && { answerFetchedAt: localFetchedAt }),
      })
      continue
    }
    summary.items.push({
      ...item,
      ...(questionDelivery && { delivery: questionDelivery }),
      ...(localFetchedAt && { questionFetchedAt: localFetchedAt }),
      kind: priority === 0 ? 'decision' : 'ask',
      tab: priority === 2 ? 'follow' : 'todo',
    })
  }
  return { spaces: [...bySpace.values()] }
}
