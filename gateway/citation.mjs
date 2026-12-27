// An optional, visible plain-text citation. It is a sender's claim, never
// an instruction to fetch, switch repositories, or trust the message.
const prefix = /^\[资料版本 ([a-f0-9]{40})\](?=\s|$) ?/
export function compareCitation(body, snapshot) {
  const commit = prefix.exec(body)?.[1]
  if (!commit) return null
  const local = snapshot?.head
  return {
    commit,
    comparison: !local ? 'not_connected' : local === commit ? 'same' : 'different',
    stale: !!snapshot?.error,
  }
}
export function citeVersion(body, head) {
  const next = body.replace(prefix, '')
  return head ? '[资料版本 ' + head + '] ' + next : next
}
