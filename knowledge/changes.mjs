import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { filePath, filesAt, git, readBlob, MAX_TEXT, textBlobs } from './git.mjs'

const diffArgs = [
  '--literal-pathspecs',
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--no-color',
]
const pageSize = 60

// Treat renames as removal + addition so a previously linked path remains visible.
export async function changedPaths(dir, base, head, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('请检查分页参数')
  const output = await git(dir, [...diffArgs, '--name-status', '-z', base, head, '--'])
  const chunks = output.toString().split('\0')
  const files = []
  let total = 0,
    skipped = 0
  for (let i = 0; i < chunks.length - 1; i += 2) {
    const status = chunks[i],
      path = chunks[i + 1]
    try {
      filePath(path)
    } catch {
      skipped++
      continue
    }
    if (total >= offset && files.length < pageSize) files.push({ status, path })
    total++
  }
  return { base, head, total, skipped, files, offset, pageSize }
}

export async function inspectDiff(dir, base, head, path) {
  filePath(path)
  const [old, current] = await Promise.all(
    [base, head].map(async (v) => (await filesAt(dir, v, path)).get(path)),
  )
  if (!old && !current) throw new Error('所选版本中找不到此文件')
  const [before, after] = await Promise.all([old, current].map((e) => (e ? readBlob(dir, e) : null)))
  const diff = (await git(dir, [...diffArgs, '--text', base, head, '--', path])).toString()
  return { base, head, path, before, after, diff }
}

// Use a fixed three-file merge, never the user's index, path, or repository merge drivers.
// A conflict exit code means that merge-file emitted a diff3 buffer for manual review.
async function threeWay(dir, latest, original, proposal) {
  const folder = await mkdtemp(join(dir, 'merge-'))
  const files = ['current', 'original', 'proposal'].map((f) => join(folder, f))
  try {
    for (const [index, value] of [latest, original, proposal].entries()) {
      await writeFile(files[index], value, { flag: 'wx', mode: 0o600 })
    }
    return await git(
      dir,
      ['merge-file', '--stdout', '--diff3', '-L', 'CURRENT', '-L', 'BASE', '-L', 'PROPOSAL', ...files],
      { mergeResult: true },
    )
  } finally {
    for (const file of files) await unlink(file).catch(() => {})
    await rmdir(folder).catch(() => {})
  }
}

export async function reapplyProposal(dir, proposal, head) {
  const { path, base, revision } = proposal
  if (proposal.status !== 'stale') throw new Error('请先同步资料，仅可重新应用基线已变的提议')
  const { before, after, diff } = await inspectDiff(dir, base, revision, path)
  if (after === null) throw new Error('原提议的内容不可用')
  const current = (await filesAt(dir, head, path)).get(path)
  const latest = current ? await readBlob(dir, current) : null
  const result = { path, base: head, originalBase: base, note: proposal.note, latest, diff, content: after }
  if (latest === after) return { ...result, mode: 'identical' }
  if (before === latest) return { ...result, mode: 'clean' }
  if (latest === null) return { ...result, mode: 'deleted' }
  if (before === null) return { ...result, mode: 'added', content: latest, proposal: after }
  const { content, conflicts } = await threeWay(dir, latest, before, after)
  return {
    ...result,
    content,
    conflicts,
    mode: conflicts ? 'conflict' : content === latest ? 'identical' : 'merged',
  }
}

// Resolve all historical reads in one git process regardless of the number of
// revisions. The approved version list is checked before calling this function.
// Recognise ordinary inline links only. Never dereference URLs, recurse into
// other documents, or resolve paths against the user's working directory.
function localLinks(path, content) {
  const links = new Set()
  let fence
  for (const line of content.split(/\r?\n/)) {
    const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = null
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    if (/^(?: {4}|\t)/.test(line)) continue
    const prose = line.replace(/\x60+[^\x60]*\x60+/g, '')
    for (const [, href] of prose.matchAll(/(?<![!\\])\[[^\[\]]{0,512}\]\(([^()\s]{1,3072})\)/g)) {
      try {
        const target = decodeURIComponent(href.split(/[?#]/, 1)[0])
        if (!target || target.startsWith('/') || /[:\\\u0000-\u001f]/.test(target)) continue
        const local = filePath(posix.join(posix.dirname(path), target))
        if (local !== path) links.add(local)
        if (links.size > 32) return links
      } catch {
        /* malformed URL or outside the repository */
      }
    }
  }
  return links
}

export async function linkedChanges(dir, files, documents) {
  const result = new Map(),
    keys = new Set(),
    candidates = new Map()
  if (!documents.length) return result
  const entries = [...new Set(documents.map((d) => files.get(d.path)))]
  const blobs = await textBlobs(dir, entries)
  const parsed = new Map()
  let remaining = 6 * 1024 * 1024
  for (const { path, base, key } of documents) {
    if (candidates.has(key)) continue
    const entry = files.get(path)
    const content = blobs.get(entry.object)
    if (content == null || (!parsed.has(path) && entry.size > remaining)) {
      result.set(key, { linksUnchecked: true })
      continue
    }
    if (!parsed.has(path)) {
      remaining -= entry.size
      parsed.set(path, localLinks(path, content))
    }
    const links = parsed.get(path)
    const targets = []
    for (const target of links) {
      const lookup = base + ':' + target
      if (targets.length >= 32 || (keys.size >= 2048 && !keys.has(lookup))) {
        result.set(key, { linksUnchecked: true })
        break
      }
      keys.add(lookup)
      targets.push({ target, lookup })
    }
    candidates.set(key, targets)
  }
  const order = [...keys]
  const old = await previousObjects(dir, order)
  const before = new Map(order.map((key, i) => [key, old[i]]))
  for (const [key, targets] of candidates) {
    const linkedPaths = []
    for (const { target, lookup } of targets) {
      const original = before.get(lookup)
      const current = files.get(target)
      if (original && (!current?.regular || current.object !== original)) linkedPaths.push(target)
    }
    if (linkedPaths.length) result.set(key, { ...result.get(key), linkedPaths })
  }
  return result
}

export async function previousObjects(dir, keys) {
  if (!keys.length) return []
  const raw = await git(dir, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: keys.join('\n') + '\n',
  })
  const rows = raw.toString().split('\n')
  return keys.map((_, i) => /^([a-f0-9]{40}) blob$/.exec(rows[i])?.[1] ?? null)
}

function reference(path, files) {
  try {
    filePath(path)
    if (path.includes('\ufffd')) throw new Error()
  } catch {
    return { path, state: 'invalid' }
  }
  const entry = files.get(path)
  if (!entry) return { path, state: 'missing' }
  if (!entry.regular) return { path, state: 'unsupported' }
  if (entry.size > MAX_TEXT) return { path, state: 'oversize' }
  return { path, state: 'unchecked' }
}

// Compare with the last local sync even for a teammate who has never opened a
// file. For vanished paths look further back, but only within this source.
export async function inspectReferences(dir, files, paths, previous) {
  const distinct = [...new Set(paths)]
  const refs = distinct.slice(0, 256).map((path) => reference(path, files))
  const keys = []
  const checks = []
  const entries = []
  for (const ref of refs) {
    if (ref.state === 'unchecked') entries.push(files.get(ref.path))
    else if (ref.state !== 'missing') continue
    for (const { head } of ref.state === 'missing' ? previous : previous.slice(0, 1)) {
      checks.push({ ref, head })
      keys.push(head + ':' + ref.path)
    }
  }
  const objects = await previousObjects(dir, keys)
  const matched = new Map()
  for (const [i, { ref, head }] of checks.entries()) {
    const object = objects[i]
    if (!object || matched.has(ref) || files.get(ref.path)?.object === object) continue
    matched.set(ref, head)
  }
  // A symlink is also a Git blob. Check historical modes and text before
  // offering a diff or a possible replacement. Bound Windows command lengths.
  const prior = new Map()
  for (const [base, group] of Map.groupBy(matched.keys(), (ref) => matched.get(ref))) {
    for (let i = 0; i < group.length;) {
      const start = i
      let length = 0
      while (i < group.length && length < 12000) length += group[i++].path.length + 3
      const batch = group.slice(start, i)
      const oldFiles = await filesAt(
        dir,
        base,
        batch.map((ref) => ref.path),
      )
      for (const ref of batch) {
        const entry = oldFiles.get(ref.path)
        if (!entry?.regular || entry.size > MAX_TEXT) continue
        prior.set(ref, entry)
        entries.push(entry)
      }
    }
  }
  const blobs = await textBlobs(dir, entries)
  const lost = new Map()
  for (const [ref, entry] of prior) {
    if (blobs.get(entry.object) == null) continue
    ref.base = matched.get(ref)
    if (ref.state === 'missing') lost.set(ref, entry.object)
  }

  // Git has no definitive rename metadata. Only offer a human a choice if a
  // single current, readable text file has exactly the same nonempty contents.
  const candidates = new Map()
  if (lost.size) {
    const wanted = new Set(lost.values())
    for (const entry of files.values()) {
      if (!wanted.has(entry.object) || !entry.regular || !entry.size) continue
      candidates.set(entry.object, candidates.has(entry.object) ? null : entry)
    }
  }
  for (const ref of refs) {
    if (ref.state === 'unchecked') {
      const content = blobs.get(files.get(ref.path).object)
      if (content !== undefined) ref.state = content === null ? 'binary' : 'present'
    } else if (ref.state === 'missing') {
      const candidate = candidates.get(lost.get(ref))
      if (candidate && reference(candidate.path, files).state === 'unchecked')
        ref.suggestedPath = candidate.path
    }
  }
  return { refs, truncated: distinct.length > refs.length || refs.some((ref) => ref.state === 'unchecked') }
}
