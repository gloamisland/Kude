// Keep comparisons local. Strip common edges and bound the work even for
// documents consisting of thousands of very short lines.
export function compareLines(before, after) {
  if (before === after) return []
  const a = before.split('\n'),
    b = after.split('\n')
  let i = 0,
    j = 0,
    m = a.length,
    n = b.length
  while (i < m && j < n && a[i] === b[j]) {
    i++
    j++
  }
  while (m > i && n > j && a[m - 1] === b[n - 1]) {
    m--
    n--
  }
  const changes = []
  function emit(kind, start, lines) {
    if (lines.length) changes.push({ kind, start: start + 1, text: lines.join('\n') })
  }
  const width = n - j + 1
  if ((m - i + 1) * width > 500000 || m - i + n - j > 2000) {
    emit('removed', i, a.slice(i, m))
    emit('added', j, b.slice(j, n))
    return changes
  }
  const base = i * width + j
  const score = new Uint16Array((m - i + 1) * width)
  for (let x = m - 1; x >= i; x--) {
    for (let y = n - 1; y >= j; y--) {
      const k = x * width + y - base
      score[k] = a[x] === b[y] ? 1 + score[k + width + 1] : Math.max(score[k + 1], score[k + width])
    }
  }
  while (i < m || j < n) {
    const x = i,
      y = j
    while (i < m || j < n) {
      if (i < m && j < n && a[i] === b[j]) break
      const k = i * width + j - base
      if (i < m && (j === n || score[k + width] >= score[k + 1])) i++
      else j++
    }
    emit('removed', x, a.slice(x, i))
    emit('added', y, b.slice(y, j))
    i++
    j++
  }
  return changes
}

// Only suggest a merge when the two changed line ranges in the same
// base are separate. No guessing for overlapping edits or shared insert points.
export function mergeRevisions(base, mine, theirs) {
  if (
    ![base, mine, theirs].every((v) => typeof v === 'string') ||
    mine === theirs ||
    mine === base ||
    theirs === base
  )
    return null
  const lines = base.split('\n')
  function edit(next) {
    const rows = next.split('\n')
    let start = 0,
      end = lines.length,
      limit = rows.length
    while (start < end && start < limit && lines[start] === rows[start]) start++
    while (start < end && start < limit && lines[end - 1] === rows[limit - 1]) {
      end--
      limit--
    }
    return { start, end, rows: rows.slice(start, limit) }
  }
  const [a, b] = [edit(mine), edit(theirs)].sort((x, y) => x.start - y.start)
  if (a.end > b.start || a.start === b.start || (a.end === b.start && b.start === b.end)) return null
  return [
    ...lines.slice(0, a.start),
    ...a.rows,
    ...lines.slice(a.end, b.start),
    ...b.rows,
    ...lines.slice(b.end),
  ].join('\n')
}

// Offsets refer to the original text, including CRLF. A heading's section
// includes its subsections. Fenced examples are never insertion targets.
export function documentSections(text) {
  const out = [],
    stack = []
  let fence = ''
  for (const line of text.matchAll(/[^\n]+/gu)) {
    const raw = line[0].trimEnd()
    if (fence) {
      if (raw.startsWith(fence) && raw.split('').every((ch) => ch === fence[0])) fence = ''
      continue
    }
    fence = raw.match(/^(\x60{3,}|~{3,})/u)?.[0] || ''
    if (fence) continue
    const heading = /^(#{1,6})\s+(.+)/u.exec(raw)
    if (!heading) continue
    const level = heading[1].length
    while (stack.length && stack.at(-1).level >= level) stack.pop().end = line.index
    const row = { level, name: heading[2], start: line.index, end: text.length }
    stack.push(row)
    out.push(row)
  }
  return out
}
export function insertNote(text, note, section) {
  const end = section?.end ?? text.length
  const gap = text.includes('\r\n') ? '\r\n\r\n' : '\n\n'
  const prefix = text.slice(0, end),
    suffix = text.slice(end)
  const trailing = prefix.match(/(?:\r?\n)+$/u)?.[0] || ''
  return prefix.slice(0, prefix.length - trailing.length) + gap + note + (suffix ? gap : trailing) + suffix
}

// The editor can only quote text already visible in this public discussion.
// Never keep attachment data, delivery routes or account details in a draft.
export function discussionSources(rows, spaceId, actor, me) {
  const result = []
  const seen = new Set()
  for (const row of rows) {
    if (
      !spaceId ||
      row.spaceId !== spaceId ||
      row.to !== '*' ||
      !['post', 'reply'].includes(row.kind) ||
      row.status === 'cancelled' ||
      actor[row.from]?.sample ||
      (row.from === me && row.delivery?.total === 0) ||
      !row.body?.trim() ||
      !row.id ||
      seen.has(row.id)
    )
      continue
    const { id, from, createdAt, body } = row
    result.push({ id, from, createdAt, body, ...(row.parentId && { parentId: row.parentId }) })
    seen.add(id)
  }
  return result.sort((a, b) => a.createdAt - b.createdAt)
}

export function collectText(sources, ids) {
  return sources
    .filter((row) => ids.has(row.id))
    .map((row) => row.body)
    .join('\n\n')
}

// Earlier activities can refer to a snapshot hash rather than a document revision.
export function activityDocumentVersion(row) {
  return /^[1-9]\d{0,8}$/.test(String(row.version)) ? Number(row.version) : null
}

export function readableExcerpt(excerpt, query) {
  if (!excerpt) return ''
  const plain = excerpt
    .replace(/(^|\s)#{1,6}\s+/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim()
  return plain.toLowerCase().includes(query.trim().toLowerCase()) ? plain : excerpt
}

// Legacy references follow the latest document. A new link records exactly
// what the sender chose, even if a teammate publishes while the draft is open.
export function documentLink({ path, version }) {
  const tick = String.fromCharCode(96)
  if (!path || /[\r\n]/u.test(path)) return ''
  if (!Number.isSafeInteger(version) || version < 1)
    return path.includes(tick) ? '' : tick + '资料：' + path + tick
  return tick + '资料 v' + version + '：' + path.replaceAll('%', '%25').replaceAll(tick, '%60') + tick
}

export function parseDocumentLink(token) {
  const tick = String.fromCharCode(96)
  if (!token.startsWith(tick) || !token.endsWith(tick)) return null
  const match = /^资料(?: v([1-9]\d{0,15}))?：(.+)$/u.exec(token.slice(1, -1))
  if (!match || match[2].includes(tick)) return null
  if (!match[1]) return { path: match[2] }
  const version = Number(match[1])
  if (!Number.isSafeInteger(version)) return null
  return { path: match[2].replaceAll('%60', tick).replaceAll('%25', '%'), version }
}
