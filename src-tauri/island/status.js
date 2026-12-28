// Both surfaces describe confirmed events only. An acknowledged delivery
// isn't a read, a read isn't an answer, and waiting isn't model activity.
// Keep idle state useful without putting names or message bodies in the
// compact window. Human tasks are prioritised separately by the desktop.
export function compactHint(agents, pending, queued, blocked = false, replies = 0) {
  if (blocked) return 'disconnected'
  if (queued.length) return 'queued:' + Math.min(1000, queued.length)
  const waiting = pending.filter(
    (m) => m.kind === 'ask' && !m.answeredAt && !m.answerId && m.status !== 'cancelled',
  )
  if (waiting.length) return 'waiting:' + Math.min(1000, waiting.length)
  if (replies > 0) return 'answered:' + Math.min(1000, replies)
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
  decision: [disc, 'M12 17.5v-2.7L17 8M12 14.8 7 8M7 11V8h3M14 8h3v3'],
  question: [disc, 'M9 9a3 3 0 1 1 4.5 2.6Q12 12.4 12 14M12 17h.01'],
  waiting: [clock, 'M12 6.5V12l3.6 2.1'],
  queued: [
    'M5 3h14M5 21h14M7 3v3a5 5 0 0 0 2 4l3 2-3 2a5 5 0 0 0-2 4v3M17 3v3a5 5 0 0 1-2 4l-3 2 3 2a5 5 0 0 1 2 4v3',
    'M9 6h6M10 7.5h4M10 18l2-1.5 2 1.5',
  ],
  attachment: [
    'M6 16.5 15.1 7.4a2.3 2.3 0 1 1 3.25 3.25l-9 9a4 4 0 1 1-5.7-5.6l10-10a5.7 5.7 0 0 1 8.2 7.9',
    'M21.85 11.95 13 20.8',
  ],
  file: [sheet, 'M8 12h7.5M8 16h5'],
  reply: ['M10 6v4c6 0 9 1.8 11 9-4-4-7.5-4-11-4v4l-7-6.5Z', ''],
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
export function activitySymbol(item) {
  const name = shape(item)
  const [base, mark] = symbols[name]
  return { name, base, mark }
}
