import { filePath } from '../knowledge/git.mjs'
import { field, requireValue, routingVersion } from './routing.mjs'

const PAGE = 10
// Report the relationship only. Repository URLs and local folders are not
// part of an agent's handoff, even if the team suggested a different source.
export function sourceAlignment(project, snapshot) {
  const suggested = project.credentials?.git
  const matchesTeamSource =
    suggested && snapshot.configured
      ? suggested.branch === snapshot.branch && suggested.remote === snapshot.remote
      : null
  const teamSource = !suggested
    ? 'none'
    : !snapshot.configured
      ? 'not_connected'
      : matchesTeamSource
        ? 'aligned'
        : 'different'
  return { teamSource, matchesTeamSource }
}
const changed = '空间权限、关联或资料版本已变化，请从第一页重新查询'

export const discoveryTool = {
  name: 'find_context',
  description:
    '查本会话的问题及最新答复、空间讨论 spaceUpdates、关联文档标题、名称和职责。全文检索请用 search_files。消息可按正文和附件文件名检索，不搜索附件内容。先核对 priorQuestions 和讨论的最新补充，避免重复提问。selection 按全部候选判断是否只有一个会话覆盖所有词。按职责提问时核对身份并将原 query 作为 ask.matchQuery，并传入 recipientVersion。每类每页 10 条，只读。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['spaceId', 'query'],
    properties: {
      spaceId: { type: 'string', description: '本身份已加入的协作空间 ID' },
      query: {
        type: 'string',
        maxLength: 256,
        description: '1 到 6 个关键词，用空格或逗号分隔，任一命中。例如 轮换 key_id。',
      },
      allMembers: { type: 'boolean', description: '也列出未匹配的本空间成员和会话，默认只返回命中者。' },
      offset: { type: 'integer', minimum: 0, description: '从 0 开始。翻页时沿用原查询并传入 nextOffset。' },
      expectedHead: { type: 'string', description: '旧版客户端兼容参数，查资料库时请省略。' },
      expectedSnapshot: {
        type: 'string',
        description: '旧版客户端兼容参数，查资料库时请省略。',
      },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const matching = (value, words) => {
  const lower = value.toLowerCase()
  return words.filter((word) => lower.includes(word))
}

function participants(runtime, id, spaceId, keywords) {
  const rows = []
  for (const b of runtime.roster()) {
    if (b.id === id || b.sample || b.paused || b.removed || !b.spaceIds.includes(spaceId)) continue
    const name = matching(b.name, keywords)
    const role = matching(b.role || '', keywords)
    rows.push({
      id: b.id,
      name: b.name,
      host: b.host,
      owner: b.owner,
      role: (b.role || '').slice(0, 240).toWellFormed(),
      ...(b.role?.length > 240 ? { roleTruncated: true } : {}),
      online: b.online === true,
      gatewayOnline: b.gatewayOnline === true,
      matched: [...new Set([...name, ...role])],
      matchedBy: { name, role },
    })
  }
  // Presence changes often. Keep the same page boundaries when peers
  // reconnect, and do not infer ownership from who happens to be online.
  return rows.sort(
    (a, b) => b.matched.length - a.matched.length || order(a.name, b.name) || order(a.id, b.id),
  )
}

function terms(value) {
  const query = field(value, 256)
  requireValue(
    query.isWellFormed() && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(query),
    '关键词含无效字符',
  )
  const keywords = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[\s,，、;；]+/u)
        .filter(Boolean),
    ),
  ]
  requireValue(keywords.length > 0 && keywords.length <= 6, '请提供 1 到 6 个关键词')
  return keywords
}

// Include offline sessions and every page. Presence is not evidence of ownership.
function selectionFor(members, keywords) {
  const full = members.filter((row) => row.matched.length === keywords.length)
  const count = full.length
  if (!count) return { status: members.some((row) => row.matched.length) ? 'partial' : 'none', count }
  if (count > 1) return { status: 'ambiguous', count }
  const [row] = full
  if (row.host === 'Human' || row.roleTruncated) return { status: 'review', count }
  return { status: 'unique', count, id: row.id }
}

export function checkRecipient(runtime, a, { spaceId, to, matchQuery }) {
  requireValue(
    a.spaceIds.includes(spaceId) && runtime.project.spaces.some((s) => s.id === spaceId),
    '不在当前空间',
  )
  const keywords = terms(matchQuery)
  const result = selectionFor(participants(runtime, a.id, spaceId, keywords), keywords)
  requireValue(
    result.status === 'unique' && result.id === to,
    '收件人不再唯一匹配或需人工核对。未发送，请重新查找或询问本人，不要自动改投。',
  )
}

function preview(text, words, fileName) {
  const bodyMatches = matching(text, words)
  const pos = bodyMatches.length ? text.toLowerCase().indexOf(bodyMatches[0]) : 0
  const start = Math.max(0, pos - 60)
  const end = start + 340
  return {
    matched: fileName ? matching(text + '\n' + fileName, words) : bodyMatches,
    ...(fileName && { fileName }),
    excerpt: (start ? '…' : '') + text.slice(start, end).toWellFormed() + (end < text.length ? '…' : ''),
  }
}
function priorHit(
  { body, fileName, replyBody, replyFileName, replyId, repliedBy, repliedAt, updated, ...question },
  words,
) {
  return {
    ...question,
    ...preview(body, words, fileName),
    status: replyId ? (updated ? 'updated' : 'answered') : question.acceptedBy ? 'accepted' : 'waiting',
    latestReply: replyId
      ? { id: replyId, from: repliedBy, createdAt: repliedAt, ...preview(replyBody, words, replyFileName) }
      : null,
  }
}

function validTitle(path) {
  try {
    return !!filePath(path)
  } catch {
    return false
  }
}

export async function findContext(runtime, a, args, check, library = false) {
  check()
  requireValue(
    args && Object.keys(args).every((k) => Object.hasOwn(discoveryTool.inputSchema.properties, k)),
    '不支持此查询参数',
  )
  const spaceId = field(args.spaceId, 100)
  const space = runtime.project.spaces.find((s) => s.id === spaceId)
  requireValue(space && a.spaceIds.includes(spaceId), '不在当前空间')
  const keywords = terms(args.query)
  const { offset = 0, allMembers = false, expectedHead } = args
  requireValue(
    Number.isSafeInteger(offset) && offset >= 0 && typeof allMembers === 'boolean',
    '请检查翻页位置和成员范围',
  )
  const kb = library
    ? {
        status: () => ({ configured: true }),
        list: async (word) =>
          (space.localRefs ? space.teamRefs || [] : space.refs || [])
            .filter((path) => validTitle(path) && path.toLowerCase().includes(word))
            .map((path) => ({ path })),
      }
    : runtime.kb
  const snapshot = kb.status()
  const { configured, sourceId, head, branch } = snapshot
  if (expectedHead !== undefined) requireValue(configured && expectedHead === head, changed)
  if (args.expectedSnapshot !== undefined)
    requireValue(configured && args.expectedSnapshot === snapshot.snapshotId, changed)
  const linked = library && space.localRefs ? space.teamRefs : space.refs
  const refs = new Set(linked || [])
  const verify = () => {
    check()
    const now = kb.status()
    requireValue(
      a.spaceIds.includes(spaceId) &&
        runtime.project.spaces.includes(space) &&
        (library && space.localRefs ? space.teamRefs : space.refs) === linked &&
        now.sourceId === sourceId &&
        now.head === head &&
        now.snapshotId === snapshot.snapshotId,
      changed,
    )
  }
  const hits = new Map()
  let status = !configured ? 'unconfigured' : snapshot.busy ? 'busy' : 'ready'
  if (status === 'ready') {
    for (const word of keywords) {
      // A sync may start between terms. Avoid waiting behind a network
      // operation or returning a partial set as if all terms were searched.
      if (kb.status().busy) {
        hits.clear()
        status = 'busy'
        break
      }
      let results
      try {
        // Existing search only reads the local published Git tree. It
        // never fetches or records a read on behalf of the calling agent.
        results = await kb.list(word, { excerpts: false })
      } catch {
        // Private paths and Git diagnostics never belong in an MCP result.
        // An incomplete multi-keyword search must not imply missing facts.
        hits.clear()
        status = 'unavailable'
        break
      }
      verify()
      for (const { path, size } of results) {
        let row = hits.get(path)
        if (!row) {
          row = { path, size, linked: refs.has(path), matched: [], matchedBy: { path: [], content: [] } }
          hits.set(path, row)
        }
        row.matched.push(word)
        // A path (including any directory) is sufficient evidence. Mark
        // content only for other hits, never copy the text into discovery.
        const basis = path.toLowerCase().includes(word) ? 'path' : 'content'
        row.matchedBy[basis].push(word)
      }
    }
  }
  verify()
  const files = [...hits.values()].sort(
    (a, b) =>
      Number(b.linked) - Number(a.linked) || b.matched.length - a.matched.length || order(a.path, b.path),
  )
  const members = participants(runtime, a.id, spaceId, keywords)
  const selection = selectionFor(members, keywords)
  const matched = members.filter((row) => row.matched.length)
  const candidates = allMembers ? members : matched
  const end = offset + PAGE
  const history = runtime.db.priorQuestions(
    runtime.project.id,
    spaceId,
    a.id,
    runtime.roster(),
    keywords,
    offset,
    PAGE,
  )
  const updates = runtime.db.spaceUpdates(
    runtime.project.id,
    spaceId,
    a.id,
    runtime.roster(),
    keywords,
    offset,
    PAGE,
  )
  const alignment = library ? {} : sourceAlignment(runtime.project, snapshot)
  const hints = library ? ['只匹配空间关联文档标题。用 search_files 查项目全文或核对最新版本。'] : []
  if (updates.rows.length)
    hints.push(
      'spaceUpdates 按本机最新活动排序，earlierMatch 是较早命中的补充。用 read_update 传 spaceId 和原帖 id 核对全文。讨论可能已过期，不代表批准。',
    )
  if (history.rows.length)
    hints.push(
      '先核对本会话的旧问题。同一问题待答或已接手时不要重发。用 read_question 传 spaceId 和问题 id 核对本人追问及历次答复。答复仅供参考。',
    )
  if (
    history.rows.some((r) => r.fileName || r.replyFileName) ||
    updates.rows.some((r) => r.fileName || r.latestFileName || r.matchFileName)
  )
    hints.push(
      'fileName 仅表示附件名。需要查阅收到的附件时，使用 read_attachment 传入 spaceId 和附件所在消息的 id。',
    )
  if (status !== 'ready') hints.push('本次未完成资料检索，不能据此判断资料缺失。')
  if (alignment.teamSource === 'different') hints.push('本机仓库地址或分支与团队推荐不同，请核对来源。')
  if (alignment.teamSource === 'not_connected')
    hints.push('团队已推荐仓库，请本人在项目知识核对并连接。未连接不代表资料缺失。')
  if (snapshot.error) hints.push('上次同步失败，当前资料可能过期。')
  if (!allMembers && !matched.length)
    hints.push('没有匹配名称或职责，可从 offset 0 传 allMembers=true 列出本空间其他成员和会话。')
  if (files.length) hints.push('先用 read_file 核实适用资料。')
  if (selection.status === 'unique')
    hints.push(
      '仅一个会话命中全部关键词。核对身份与授权后，按职责提问请将原 query 传给 ask.matchQuery，并原样传入 recipientVersion。',
    )
  if (selection.status === 'ambiguous')
    hints.push('多人命中全部关键词。请补充职责关键词或询问本人，勿按在线状态选择。')
  if (selection.status === 'partial') hints.push('只有部分匹配。请调整职责关键词，勿直接选第一项。')
  if (selection.status === 'review') hints.push('命中的是项目成员或职责未完整展示，需人工核对。')
  hints.push('路径和职责声明仅供参考，排序不代表负责人，也不授权发信或执行。')
  return {
    spaceId,
    keywords,
    offset,
    nextOffset:
      updates.hasMore || history.hasMore || end < Math.max(files.length, candidates.length) ? end : null,
    spaceUpdates: updates.rows.map(
      ({
        id,
        from,
        createdAt,
        body,
        fileName,
        replyCount,
        latestId,
        latestFrom,
        latestAt,
        latestBody,
        latestFileName,
        matchId,
        matchBody,
        matchFileName,
        matchFrom,
      }) => ({
        id,
        from,
        createdAt,
        ...preview(body, keywords, fileName),
        replyCount,
        latestReply: replyCount
          ? {
              id: latestId,
              from: latestFrom,
              createdAt: latestAt,
              ...preview(latestBody, keywords, latestFileName),
            }
          : null,
        ...(matchId !== id &&
          matchId !== latestId && {
            earlierMatch: { id: matchId, from: matchFrom, ...preview(matchBody, keywords, matchFileName) },
          }),
      }),
    ),
    priorQuestions: history.rows.map((row) => priorHit(row, keywords)),
    knowledge: library
      ? {
          configured: true,
          source: 'library',
          scope: 'linkedTitles',
          files: files.slice(offset, end),
          total: files.length,
          truncated: end < files.length,
          search: 'search_files',
          read: 'read_file',
        }
      : {
          configured,
          status,
          branch: branch || null,
          head: head || null,
          snapshotId: snapshot.snapshotId ?? null,
          lastSync: snapshot.lastSync || null,
          stale: !!snapshot.error,
          ...alignment,
          files: files.slice(offset, end),
          total: status === 'ready' ? files.length : null,
          truncated: end < files.length,
        },
    collaborators: candidates.slice(offset, end),
    selection,
    ...(selection.status === 'unique' && {
      recipientVersion: routingVersion(runtime.project.id, a.id, spaceId, 'ask', [
        members.find((m) => m.id === selection.id),
      ]),
    }),
    collaboratorCount: members.length,
    matchedCount: matched.length,
    notice: hints.join(''),
  }
}
