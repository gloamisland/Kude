// Only verified reads may add a label. Keep the filename's distinctive suffix
// (often a date or version) and never put a path or body on the desktop.
export function documentLabel(file) {
  if (typeof file !== 'string') return ''
  const name = file
    .split(/[\\/]/)
    .pop()
    .replace(/\.(md|markdown)$/i, '')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .trim()
    .replace(/\s+/g, ' ')
  if (!name || /^\.+$/.test(name)) return ''
  const chars = Array.from(
    new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(name),
    (x) => x.segment,
  )
  // Leave room for 查阅《》 and keep the distinctive suffix when the strip
  // reaches its width limit. Wide Latin letters need more than half a cell.
  const size = (c) => (/^[\x20-\x7e]$/.test(c) && !/[A-Zwm@%]/.test(c) ? 1 : 2)
  let width = 0
  if (chars.every((c) => (width += size(c)) <= 30)) return name
  const take = (list, n) => {
    const result = []
    for (const c of list) {
      n -= size(c)
      if (n < 0) break
      result.push(c)
    }
    return result
  }
  return (
    take(chars, 18).join('').trimEnd() +
    '…' +
    take([...chars].reverse(), 10)
      .reverse()
      .join('')
      .trimStart()
  )
}

// Human requests are prioritised separately by the desktop.
export function reuseRequest(project, doc) {
  return '请查阅 Kude 中这份资料的指定版本，结合当前任务说明哪些内容适用，注明出处。\n' +
    '项目「' + project + '」 · ' + doc.path + ' · v' + doc.version
}

export function compactHint(
  agents,
  pending,
  queued,
  blocked = false,
  replies = 0,
  offers = 0,
  lookups = 0,
  questions = 0,
  { handoffs = 0, drafts = 0, pulse = null, document = '', progress = '', relayOffline = false } = {},
) {
  if (blocked) return 'disconnected'
  if (questions > 0) return 'review:' + Math.min(20, questions)
  if (lookups > 0) return 'lookup:' + Math.min(20, lookups)
  if (handoffs > 0) return 'handoff:' + Math.min(100, handoffs)
  const held = agents.filter(
    (a) => a.local && !a.paused && a.automatic?.status === 'awaitingIdle' && a.automatic.pending > 0,
  )
  if (held.length) return 'hold:' + Math.min(1000, held.length)
  if (pulse === 'answered' && replies > 0) return 'answered:' + Math.min(1000, replies)
  if (progress === 'reading' || progress === 'searching') return progress
  if (pulse === 'read') {
    const title = documentLabel(document)
    return title ? 'read:1:' + title : 'read:1'
  }
  if (pulse === 'contact') return 'contact:1'
  const waiting = pending.filter(
    (m) => m.kind === 'ask' && !m.answeredAt && !m.answerId && m.status !== 'cancelled',
  )
  if (replies > 0 && !queued.length && !waiting.length) return 'answered:' + Math.min(1000, replies)
  if (drafts > 0) return 'draft:' + Math.min(100, drafts)
  if (offers > 0) return 'offers:' + Math.min(100, offers)
  if (queued.length) return (relayOffline ? 'backlog:' : 'queued:') + Math.min(1000, queued.length)
  if (relayOffline) return 'relay'
  if (waiting.length) return 'waiting:' + Math.min(1000, waiting.length)
  const roster = agents.filter((a) => a.host !== 'Human' && !a.sample)
  const online = roster.filter((a) => a.online && !a.paused).length
  return online ? 'online:' + Math.min(1000, online) : roster.length ? 'offline' : 'empty'
}

const disc = 'M12 2a10 10 0 1 1 0 20 10 10 0 1 1 0-20Z'
const sheet =
  'M6 2.5h8L19.5 8v11A2.5 2.5 0 0 1 17 21.5H6A2 2 0 0 1 4 19.5v-15a2 2 0 0 1 2-2Z M13.5 3v4a1.5 1.5 0 0 0 1.5 1.5h4'
const clock = 'M12 2.5a9.5 9.5 0 1 1 0 19 9.5 9.5 0 0 1 0-19Z'
const bubble = 'M8 4h8a5 5 0 0 1 5 5v4a5 5 0 0 1-5 5h-5.5L5 21v-4.2A5 5 0 0 1 3 13V9a5 5 0 0 1 5-5Z'
const symbols = {
  online: ['M12 7a5 5 0 1 1 0 10 5 5 0 1 1 0-10Z', ''],
  quiet: ['M12 7a5 5 0 1 1 0 10 5 5 0 1 1 0-10Z', ''],
  decision: ['M12 21v-6M12 15 5 8V4m7 11 7-7V4', 'M2 7l3-3 3 3m8 0 3-3 3 3'],
  question: [bubble, 'M9.7 9a2.35 2.35 0 1 1 3.55 2c-.8.44-1.25.84-1.25 1.55M12 15.1v.05'],
  waiting: [clock, 'M12 6.5V12l3.6 2.1'],
  relay: ['M2 2l20 20M2 8a17 17 0 0 1 3-2M9 4a17 17 0 0 1 13 4M5 12a12 12 0 0 1 4-2M15 10a12 12 0 0 1 4 2M8 16a6 6 0 0 1 8 0', 'M12 20v-.2'],
  queued: [
    'M5 3h14M5 21h14M7 3v3a5 5 0 0 0 2 4l3 2-3 2a5 5 0 0 0-2 4v3M17 3v3a5 5 0 0 1-2 4l-3 2 3 2a5 5 0 0 1 2 4v3',
    'M9 6h6M10 7.5h4M10 18l2-1.5 2 1.5',
  ],
  attachment: [
    'M6 16.5 15.1 7.4a2.3 2.3 0 1 1 3.25 3.25l-9 9a4 4 0 1 1-5.7-5.6l10-10a5.7 5.7 0 0 1 8.2 7.9',
    'M21.85 11.95 13 20.8',
  ],
  file: [sheet, 'M8 12h7.5M8 16h5'],
  draft: [sheet, 'M9 17l.5-2.2 4.5-4.5 1.7 1.7-4.5 4.5Z'],
  lookup: ['M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Z', 'm15 15 5 5'],
  handoff: ['M3 7h17M21 17H4', 'm16 3 4 4-4 4m-8 2-4 4 4 4'],
  offers: ['m12 3 10 5-10 5L2 8Z', 'M2 12l10 5 10-5M2 16l10 5 10-5'],
  reply: ['M3 10h10a8 8 0 0 1 8 8v1', 'M9 4l-6 6 6 6'],
  fetched: ['M2 12.4l4.3 4.3 9.2-9.4', 'M8.5 12.4l4.3 4.3 9.2-9.4'],
  sent: ['', 'M4.5 12.3 10 17.5l10-11'],
  done: [disc, 'M7.6 12.3l3 3 5.9-6.4'],
  declined: [clock, 'M9 9l6 6m0-6-6 6'],
  stopped: [clock, 'M8 12h8'],
  message: [bubble, 'M8 9.5h8M8 13h5'],
}
function shape(item) {
  if (item.needsMe) return item.kind === 'decision' ? 'decision' : 'question'
  if (item.kind === 'attachment' || item.kind === 'file') return item.kind
  if (item.status === 'cancelled') return 'stopped'
  if (item.status === 'rejected') return 'declined'
  if (item.status === 'approved' || item.status === 'answered') return 'done'
  if (item.status === 'queued') return 'queued'
  if (item.waiting || item.waitingForId) return 'waiting'
  if (item.kind === 'reply') {
    if (item.status === 'fetched') return 'fetched'
    if (item.status === 'delivered' || item.status === 'read') return 'sent'
    return 'reply'
  }
  return 'message'
}
export function reminderSymbol(action) {
  const name = ({ review: 'question', hold: 'waiting', backlog: 'queued' })[action] || action
  const [base, mark] = symbols[name] || symbols.quiet
  return { name, base, mark }
}
export function activitySymbol(item) {
  const name = shape(item)
  const [base, mark] = symbols[name]
  return { name, base, mark }
}

// A reply takes over the row of its question. Keep explicitly linked
// reads with that row, in the slot of the group's newest activity.
export function activityTrail(items) {
  if (!items.length) return []
  const [lead, ...recent] = items
  const ordered = [lead, ...recent.sort((a, b) => b.at - a.at)]
  const groups = new Map()
  for (const item of ordered) {
    if (item.kind === 'ask' || item.questionKey)
      groups.set(item.questionKey || item.key, { root: item, reads: [] })
  }
  for (const item of ordered) {
    if (item.trailFor) groups.get(item.trailFor)?.reads.push(item)
  }
  const result = []
  for (const item of ordered) {
    const group = groups.get(item.trailFor || item.questionKey || item.key)
    if (!group) result.push(item)
    else if (!group.shown) {
      group.shown = true
      result.push(group.root, ...group.reads.map((read) => ({ ...read, linked: true })))
    }
  }
  return result
}
