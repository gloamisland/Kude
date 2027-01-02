import { activitySymbol, activityTrail, reminderSymbol, reuseRequest } from './status.js'
window.addEventListener('DOMContentLoaded', () => {
  const root = document.querySelector('main')
  const collapsed = document.querySelector('.compact')
  const panel = document.querySelector('.panel')
  const mark = document.querySelector('.mark')
  const placeholder = collapsed.querySelector('.brand')
  const pin = document.querySelector('.pin')
  const preview = document.querySelector('.preview')
  let previewOn = false
  function setPreview(value) {
    previewOn = value
    preview.setAttribute('aria-pressed', String(value))
    preview.setAttribute('aria-label', value ? '隐藏问答预览' : '显示问答预览')
    preview.title = value ? '隐藏问答预览' : '显示问答预览（仅本次展开）'
  }
  preview.onclick = () => {
    if (!expanded || reviewing) return
    setPreview(!previewOn)
    if (!previewOn) {
      for (const node of renderers.values()) {
        const detail = node.querySelector('.detail')
        detail.classList.remove('excerpt')
        detail.textContent = node.dataset.status || ''
        node.removeAttribute('title')
        delete node.dataset.signature
      }
      fitActivity()
    }
    refreshActivity()
  }
  const fold = document.querySelector('.fold')
  const inbox = panel.querySelector('footer button:last-child')
  let scopeTitle = ''
  let hasProject = true
  function setScope(name) {
    scopeTitle = name || ''
    if (!reviewing) heading.textContent = scopeTitle || (hasProject ? '协作动态' : 'Kude')
  }
  function syncScope(detail) {
    if (typeof detail?.hasProject !== 'boolean') return
    // A switch can arrive while a reply, document or decision is still loading.
    // Drop the visible context immediately. Drafts remain keyed by project and message.
    const scope = replying?.scope || reading?.scope || projectId || previous?.scope
    if ((!detail.hasProject && hasProject) || (scope && detail.scope && scope !== detail.scope)) {
      stopReview(false)
      forget()
      activityHint = detail.activityRows || 0
      if (expanded) refreshTimer = setTimeout(refreshActivity, 0)
    }
    hasProject = detail.hasProject
    if (previous && detail.scope !== undefined) previous.scope = detail.scope
    primaryAction()
    if (!hasProject) setScope()
  }
  const rows = [...panel.querySelectorAll('section button')]
  const empty = panel.querySelector('p')
  const inactive = {
    未接入: '当前项目还没有接入会话',
    会话离线: '当前项目暂无在线会话',
    连接中断: '连接中断，暂时无法更新协作动态',
    协作: '暂无需要你处理的事项',
  }
  const status = collapsed.querySelector('b')
  const signal = collapsed.querySelector('.signal')
  const counter = collapsed.querySelector('.counter')
  const badge = panel.querySelector('output')
  const reader = root.querySelector('.reader')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const native = (event) => window.__TAURI_INTERNALS__.invoke('notch_event', { event })
  const amount = (n) => (n >= 1000 ? '999+' : String(n))
  const available = () => rows.filter((row) => !row.hidden)
  const firstAction = () =>
    (list.classList.contains('represented') ? null : available()[0]) || flow.querySelector('button') || inbox
  let expanded = false,
    pinned = false,
    hovered = false,
    reversing = false,
    manualFold = false,
    fastFold = false,
    presented = false,
    pendingReveal = null,
    keyboard = false,
    timer,
    revision = 0,
    previous = null,
    frame,
    motion,
    compactLeft = 20,
    expandedWidth = 400,
    expandedHeight = 320

  const get = (name) => panel.querySelector(name)
  const heading = get('h1'),
    list = get('section'),
    footer = get('footer')
  const nav = get('.reviewNav'),
    draftState = get('.draft-state'),
    reuse = get('.reuse'),
    article = get('article'),
    choice = get('.choice')
  const next = get('.next'),
    prev = get('.prev'),
    back = get('.all'),
    full = get('.full')
  const yes = get('.yes'),
    no = get('.no'),
    cancel = get('.back')
  const source = get('.source'),
    sender = get('.sender'),
    body = get('.body'),
    context = get('.context'),
    result = get('.result')
  const replyBox = get('.replyBox'),
    replyInput = get('.replyBox textarea'),
    replyHint = get('.replyBox small'),
    sendReply = get('.sendReply')
  const replyDrafts = new Map()
  const draftKey = (scope, id) => JSON.stringify([scope, id])
  function showDraft(item, scope) {
    const node = renderers.get(item.questionKey || item.key)
    if (!node || node.dataset.eventKey !== item.key || node.dataset.quick !== 'true') return
    const draft = replyDrafts.has(draftKey(scope, item.messageId))
    node.dataset.draft = String(draft)
    node.querySelector('.quick').lastChild.nodeValue = draft ? '继续回复' : '回复'
    delete node.dataset.signature
  }
  let replying = null,
    composing = false
  let reviewing = false,
    reading = null,
    card = null,
    chosen = null,
    saving = false,
    confirmAfter = 0,
    sequence = 0,
    lifetime
  let drag = null,
    dragTask,
    pendingX = 0,
    pendingY = 0,
    dragEnd = false,
    ignoreClick = false
  const sheet = get('.document')
  const rail = get('.rail'),
    thumb = get('.thumb'),
    stamp = get('.stamp')
  let seek = null
  function scrollState() {
    const range = article.scrollHeight - article.clientHeight
    const offset = Math.max(0, Math.min(range, article.scrollTop))
    const overflow = range > 2
    rail.hidden = !overflow
    sheet.classList.toggle('above', overflow && offset > 2)
    sheet.classList.toggle('below', range - offset > 2)
    if (overflow) {
      const h = rail.clientHeight
      const n = Math.min(h, Math.max(23, (h * article.clientHeight) / article.scrollHeight))
      thumb.style.height = n + 'px'
      thumb.style.transform = 'translateY(' + ((h - n) * offset) / range + 'px)'
    }
    return range - offset > 2
  }
  function dragScroll(e) {
    if (seek?.id !== e.pointerId) return
    const range = rail.clientHeight - thumb.getBoundingClientRect().height
    if (range <= 0) return
    const y = e.clientY - rail.getBoundingClientRect().top - seek.delta
    article.scrollTop = (article.scrollHeight - article.clientHeight) * clamp(y / range)
  }
  rail.onpointerdown = (e) => {
    if (e.button || !e.isPrimary) return
    const box = thumb.getBoundingClientRect()
    seek = { id: e.pointerId, delta: e.target === thumb ? e.clientY - box.top : box.height / 2 }
    rail.setPointerCapture(e.pointerId)
    rail.classList.add('seeking')
    clearTimeout(timer)
    dragScroll(e)
  }
  rail.onpointermove = dragScroll
  rail.onlostpointercapture = () => {
    seek = null
    rail.classList.remove('seeking')
    autoFold()
  }
  rail.onwheel = (e) => {
    article.scrollTop += e.deltaY * (e.deltaMode === 1 ? 20 : 1)
  }
  new ResizeObserver(() => {
    if (reviewing) controls()
  }).observe(article)
  const read = get('.read')
  read.onclick = () => {
    article.scrollBy({
      top: Math.max(20, article.clientHeight - 28),
      behavior: reduced.matches ? 'instant' : 'smooth',
    })
    if (keyboard) article.focus()
  }
  function position({ floating, ...rest }) {
    view = { ...view, ...rest, floating }
    root.style.width = view.canvas.width + 'px'
    root.style.height = view.canvas.height + 'px'
    root.classList.toggle('floating', !!floating)
  }
  window.addEventListener('notch-position', (e) => {
    position(e.detail)
    paint()
  })
  // Bound the queue even if the system is busy. Physical pixels are sent as
  // accumulated deltas, never as coordinates in the moving client frame.
  async function flushDrag() {
    if (dragTask) return
    while (pendingX || pendingY || dragEnd) {
      const args = { kind: 'slide', dx: pendingX, dy: pendingY, finish: dragEnd }
      pendingX = pendingY = 0
      dragEnd = false
      dragTask = native(args)
      try {
        if (!(await dragTask) && args.finish) reader.textContent = '本次位置未保存'
      } finally {
        dragTask = null
      }
    }
  }
  for (const handle of [get('header'), collapsed]) {
    handle.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0 || (handle !== collapsed && e.target.closest('button'))) return
      clearTimeout(timer)
      drag = { id: e.pointerId, x: e.screenX, y: e.screenY, moved: false }
      handle.setPointerCapture(e.pointerId)
    })
    handle.addEventListener('pointermove', (e) => {
      if (!drag || drag.id !== e.pointerId) return
      const dx = e.screenX - drag.x,
        dy = e.screenY - drag.y
      if (!drag.moved && Math.max(Math.abs(dx), Math.abs(dy)) < 4) return
      drag.moved = true
      drag.x = e.screenX
      drag.y = e.screenY
      pendingX += Math.round(dx * devicePixelRatio)
      pendingY += Math.round(dy * devicePixelRatio)
      flushDrag()
    })
    handle.addEventListener('lostpointercapture', () => {
      if (!drag) return
      if (drag.moved) {
        dragEnd = true
        flushDrag()
        ignoreClick = true
        setTimeout(() => {
          ignoreClick = false
        }, 0)
      }
      drag = null
      autoFold()
    })
  }

  // Scope summaries to the expanded surface. Only metadata crosses this bridge.
  const flow = get('.flow'),
    history = get('.history'),
    latest = get('.latest'),
    hint = get('.placeholder')
  function animateSymbol(node, index) {
    const entering = index !== undefined
    if (reduced.matches || !expanded || reviewing || scrolling || (!entering && motion)) return
    // Inside the reveal the panel owns the entire composition. Reserve
    // individual glyph motion for a real event change or a direct hover.
    if (entering && (index >= 4 || preparing || motion)) return
    const svg = node.querySelector('.eventGlyph')
    const name = svg.dataset.symbol
    const stroke = svg.querySelector('.trace')
    if (name === 'waiting') {
      effect(
        stroke,
        {
          transform: entering
            ? ['rotate(-110deg)', 'rotate(0deg)']
            : ['rotate(0)', 'rotate(40deg)', 'rotate(0)'],
        },
        460,
      )
    } else if (name === 'decision' || name === 'question') {
      effect(
        svg,
        { transform: [entering ? 'scale(.82)' : 'scale(1)', 'scale(1.12)', 'scale(1)'], offset: [0, 0.4, 1] },
        390,
      )
    } else if (name === 'queued') {
      effect(svg, { transform: ['rotate(0)', 'rotate(180deg)'] }, 470)
    } else if (name === 'attachment') {
      effect(svg, { transform: ['rotate(0)', 'rotate(-14deg)', 'rotate(4deg)', 'rotate(0)'] }, 470)
    } else if (entering && name !== 'reply') {
      effect(stroke, { strokeDashoffset: ['1', '0'] }, 350)
    } else {
      effect(svg, { transform: ['translateY(0)', 'translateY(-2px)', 'translateY(0)'] }, 330)
    }
  }
  const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const day = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
  const renderers = new Map()
  // The window animation owns the outer SVG. Rotate only its inner strokes.
  const rotor = mark.querySelector('g')
  let turn
  function syncSpin() {
    if (!root.classList.contains('busy') || reduced.matches) return
    const phase = Date.now() % 1560
    for (const node of [rotor, status]) {
      for (const a of node.getAnimations()) {
        if (a.animationName === 'brand-turn' || a.animationName === 'ink-sweep') a.currentTime = phase
      }
    }
  }
  function finishSpin() {
    if (reviewing || reduced.matches) return
    const animation = rotor.getAnimations().find(a => a.animationName === 'brand-turn')
    const progress = animation?.effect.getComputedTiming().progress
    if (!progress) return
    turn?.cancel()
    turn = rotor.animate(
      { transform: ['rotate(' + progress * 120 + 'deg)', 'rotate(120deg)'] },
      { duration: 245, easing: 'cubic-bezier(.33,.67,.67,1)' },
    )
  }
  function turnMark(loading) {
    if (root.classList.contains('busy')) return
    if (reduced.matches || reviewing || !expanded || turn?.playState === 'running') return
    turn = rotor.animate(
      { transform: ['rotate(0deg)', 'rotate(120deg)'] },
      {
        duration: loading ? 840 : 620,
        delay: loading ? 260 : 0,
        iterations: loading ? Infinity : 1,
        easing: loading ? 'cubic-bezier(.36,.23,.64,.77)' : 'cubic-bezier(.3,.05,.18,1)',
      },
    )
  }
  function settleMark() {
    if (!turn || turn.effect.getTiming().iterations !== Infinity) return
    const { currentIteration } = turn.effect.getComputedTiming()
    if (currentIteration === null) turn.cancel()
    else {
      // Finish this third-turn instead of jumping back to the starting pose.
      turn.effect.updateTiming({ iterations: currentIteration + 1 })
      turn.updatePlaybackRate(1.65)
    }
  }
  let scrolling,
    preparing = 0,
    activityHint = 0,
    requestedRows = 0,
    requestedAnswers = 0,
    requestedHeight,
    projectId,
    loadId = 0,
    refreshTimer
  const hasTask = () => hasProject && !previous?.count && Object.hasOwn(shortcuts, previous?.action)
  const showing = () => activityHint > 0 || !!projectId || hasTask()
  // Count the entire category strip as one line. No record content is needed
  // for the initial layout, and a folded panel retains only this bounded hint.
  const lines = () =>
    result.classList.contains('success')
      ? 1
      : showing() && !reviewing
        ? Math.min(
            4,
            (renderers.size || activityHint) +
              Number(available().length > 0 && !list.classList.contains('inline')),
          )
        : 0
  const answerLines = () =>
    previewOn && !reviewing ? Math.min(4, flow.querySelectorAll('.answer').length) : 0
  function fitActivity() {
    if (preparing) return
    if (
      expanded &&
      (!motion || motion.revealing) &&
      !reviewing &&
      (requestedRows !== lines() || requestedAnswers !== answerLines() || requestedHeight !== contentHeight())
    )
      resize()
  }
  const shortLabels = ['决策', '审阅', '回复', '知识']
  rows.forEach((row, i) => {
    if (i === 0 || i === 2) {
      const icon = document.querySelector('#event').content.querySelector('.eventGlyph').cloneNode(true)
      icon.setAttribute('aria-hidden', 'true')
      row.querySelector('svg').replaceWith(icon)
      paintSymbol(row, activitySymbol({ kind: i === 0 ? 'decision' : 'ask', needsMe: true }))
    }
    const label = row.querySelector('span')
    const long = document.createElement('bdi'),
      short = document.createElement('bdi')
    long.textContent = label.firstChild.nodeValue.trim()
    long.className = 'long-label'
    short.textContent = shortLabels[i]
    short.className = 'short-label'
    label.firstChild.replaceWith(long, short)
  })
  function mode() {
    const active = showing()
    updateTask()
    focusTrail()
    root.classList.toggle('activity-mode', active)
    flow.hidden = !active
    updateScrollActions()
    if (!reviewing) {
      heading.textContent = scopeTitle || (active ? '协作动态' : '协作待办')
      heading.title = scopeTitle || ''
    }
    if (active) fitCategories()
    primaryAction()
    if (!reviewing) syncHalo()
  }
  // Resolve the footer and the category strip from the same current item.
  function singleInlineAction() {
    const singleReply =
      previous?.values?.[2] === 1 &&
      previous.count === 1 &&
      highlight?.kind === 'ask' &&
      highlight.needsMe &&
      highlight.quickReply !== false &&
      !!highlight.messageId &&
      highlight.status !== 'referred' &&
      !rows[2].hidden &&
      available().length === 1
    const singleDecision =
      previous?.values?.[0] === 1 &&
      previous.count === 1 &&
      highlight?.kind === 'decision' &&
      highlight.needsMe &&
      !!highlight.messageId &&
      !rows[0].hidden &&
      available().length === 1
    return !!(singleReply || singleDecision)
  }
  // Use full action names while they fit. Re-evaluate only on content or
  // viewport changes, never on the panel's animation frames.
  function fitCategories() {
    if (reviewing) return
    list.classList.remove('inline')
    const represented = singleInlineAction()
    list.classList.toggle('represented', represented)
    if (represented) {
      list.classList.add('inline')
      if (keyboard && list.contains(document.activeElement)) firstAction().focus({ preventScroll: true })
      return
    }
    if (!showing() || !available().length) return
    list.classList.remove('short', 'tight', 'stacked')
    // A single action can share the title row. Measure the actual label,
    // badge and trailing controls.
    if (available().length === 1) {
      list.classList.add('inline')
      const left = heading.offsetLeft + heading.offsetWidth + 10
      list.style.setProperty('--start', left + 'px')
      const end = preview.offsetWidth ? preview.offsetLeft : pin.offsetLeft
      if (left + list.offsetWidth + 6 <= end) return
      list.classList.add('short')
      if (left + list.offsetWidth + 6 <= end) return
      list.classList.remove('short', 'inline')
    }
    if (list.scrollWidth > list.clientWidth) list.classList.add('short')
    if (list.scrollWidth > list.clientWidth) list.classList.add('tight')
    if (list.scrollWidth > list.clientWidth) list.classList.add('stacked')
  }
  const decisionOwners = new Map()
  // A refresh can re-use a question row for its answer between press and
  // release. Never let the release activate a different item or project.
  let press
  function destination(node) {
    return [previous?.scope, node.dataset.eventKey, node.dataset.action, node.dataset.quick,
      node.dataset.decide, node === task ? draftHint?.id : null].join('|')
  }
  flow.addEventListener('pointerdown', (event) => {
    const node = event.target.closest('button')
    press = node && { node, key: destination(node) }
  })
  flow.addEventListener('pointercancel', () => { press = null })
  flow.addEventListener('click', (event) => {
    const node = event.target.closest('button')
    if (event.detail && press && (node !== press.node || press.key !== destination(node))) {
      event.stopImmediatePropagation()
      event.preventDefault()
      reader.textContent = '动态已更新，请重新选择'
    }
    press = null
  }, true)
  let highlight = null,
    draftHint = null
  function forget() {
    clearTimeout(scrolling)
    scrolling = null
    flow.classList.remove('scrolling')
    delete latest.dataset.new
    decisionOwners.clear()
    highlight = draftHint = null
    setPreview(false)
    turn?.cancel()
    ++loadId
    clearTimeout(refreshTimer)
    browsing = false
    returnUntil = 0
    recentRead = null
    projectId = null
    preview.disabled = true
    setScope()
    for (const node of renderers.values()) node.remove()
    renderers.clear()
    hint.hidden = true
    mode()
  }
  async function visit(item) {
    if (!projectId || !expanded || reviewing) return
    const detail = {
      kind: 'activity',
      projectId,
      key: item?.key,
      actorId: item?.actorId,
      messageId: item?.messageId,
    }
    await native(detail)
    if (!pinned) expand(false)
    else release(false)
  }
  history.onclick = () => visit()
  // Owners are structured fields. Never split an arbitrary session title on 的.
  function identity(node, name, owner) {
    node.textContent = name || ''
    if (!owner || !name?.startsWith(owner + '的')) return
    const prefix = document.createElement('span')
    prefix.className = 'owner'
    prefix.textContent = owner + '的'
    node.replaceChildren(prefix, name.slice(prefix.textContent.length))
  }
  // A glyph means the same thing in the header, in the trail and inside an action.
  function paintSymbol(node, glyph) {
    const svg = node.querySelector('.eventGlyph')
    const changed = svg.dataset.symbol !== glyph.name
    svg.dataset.symbol = glyph.name
    svg.querySelector('.shape').setAttribute('d', glyph.base)
    svg.querySelector('.trace').setAttribute('d', glyph.mark)
    return changed
  }
  const portrait = document.querySelector('#event').content.querySelector('.symbol').cloneNode(true)
  get('.identity').prepend(portrait)
  function focusIdentity(item, decision = false) {
    paintSymbol(portrait, activitySymbol({ kind: decision ? 'decision' : 'ask', needsMe: true }))
    portrait.dataset.tone = 'attention'
    root.style.setProperty('--halo', 'var(--amber)')
    identity(sender, item?.actorName, item?.actorOwner)
    source.textContent = item?.spaceName || scopeTitle
  }
  const decisionResult = { approved: '你已通过', rejected: '你已驳回', cancelled: '已取消' }
  function drawActivity(items) {
    const now = new Date().toDateString()
    decisionOwners.clear()
    for (const item of items) {
      if (item.kind === 'decision' && item.messageId) decisionOwners.set(item.messageId, item)
    }
    const keys = new Set(items.map((x) => x.questionKey || x.key))
    // Preserve the first visible surviving record when the user is reading
    // lower down. Never defer removals or retain outdated message content.
    const anchor =
      flow.scrollTop > 3 &&
      [...flow.querySelectorAll('button[data-row-key]')].find(
        (node) => keys.has(node.dataset.rowKey) && node.offsetTop + node.offsetHeight > flow.scrollTop + 2,
      )
    const anchorY = anchor && anchor.offsetTop - flow.scrollTop
    const focused = document.activeElement
    for (const [key, node] of renderers)
      if (!keys.has(key)) {
        node.remove()
        renderers.delete(key)
      }
    let cursor = hint
    for (const [index, item] of items.entries()) {
      const rowKey = item.questionKey || item.key
      let node = renderers.get(rowKey)
      if (!node) {
        node = document.getElementById('event').content.firstElementChild.cloneNode(true)
        node.dataset.rowKey = rowKey
        renderers.set(rowKey, node)
        node.addEventListener('pointerenter', () => animateSymbol(node))
      }
      // Template clones don't share the live document's animation timeline
      // until adoption. Attach before scheduling any entry effects.
      if (cursor.nextElementSibling !== node) cursor.after(node)
      cursor = node
      if (node.dataset.eventKey !== item.key) node.dataset.eventKey = item.key
      if (node.hasAttribute('data-linked') !== !!item.linked)
        node.toggleAttribute('data-linked', !!item.linked)
      const quick =
        item.kind === 'ask' &&
        item.needsMe &&
        item.status !== 'referred' &&
        !!item.messageId &&
        item.quickReply !== false
      node.onclick = () =>
        item.kind === 'decision' && item.needsMe
          ? loadCard(0, item.messageId)
          : quick
            ? loadReply(item)
            : item.kind === 'file' && item.version
              ? loadMaterial(item)
              : visit(item)
      const draft = quick && replyDrafts.has(draftKey(projectId, item.messageId))
      const tone =
        item.status === 'rejected'
          ? 'declined'
          : item.needsMe
            ? 'attention'
            : item.file
              ? 'read'
              : item.waiting
                ? 'waiting'
                : item.kind === 'reply' || item.status === 'approved' || item.status === 'answered'
                  ? 'reply'
                  : 'message'
      const glyph = activitySymbol(item)
      const decision = item.kind === 'decision'
      const material = item.kind === 'file' && !!item.version
      // The same row can move between the lead and history. Keep its
      // non-private subject separate from temporary question previews.
      const subject = material ? item.file.replace(/\.md$/i, '') || item.file : (quick || (decision && item.needsMe)) ? item.spaceName : ''
      const peer = item.file || decision || quick ? '' : item.peerName || item.spaceName
      const action = item.file
        ? item.kind === 'attachment'
          ? '查阅附件'
          : '查阅资料'
        : decision
          ? item.needsMe
            ? '等你决定'
            : '决策请求'
          : peer
            ? item.kind === 'ask'
              ? '询问'
              : item.kind === 'reply'
                ? '答复'
                : '→'
            : ''
      const status = item.askedAt
        ? [clock.format(new Date(item.askedAt)) + ' 的提问', item.reason].filter(Boolean).join(' · ')
        : item.reason
      const question = previewOn && item.questionPreview
      const answer = question && item.answerPreview
      const actionHint =
        (decision && decisionResult[item.status]) ||
        (item.kind === 'ask' && item.needsMe && item.status !== 'referred'
          ? '等你回复'
          : item.kind === 'ask' && item.waiting && ['read', 'delivered', 'fetched'].includes(item.status)
            ? '等待回复'
            : item.kind === 'reply' && item.questionKey
              ? item.status === 'fetched'
                ? '已取回答复'
                : '已回复'
              : '')
      const summary =
        (item.file && [
          item.file,
          item.version ? 'v' + item.version : '',
          item.visits > 1 ? item.visits + ' 次' : '',
        ].filter(Boolean).join(' · ')) ||
        (actionHint && [item.spaceName, actionHint].filter(Boolean).join(' · ')) ||
        (decision && item.needsMe
          ? item.spaceName || '需要你的决定'
          : status || (item.waiting ? '正在等对方回复' : item.spaceName || '查看协作经过'))
      const line = question || summary
      const at = new Date(item.at)
      const stamp = at.toDateString() === now ? clock.format(at) : day.format(at)
      const sig = JSON.stringify([
        !!item.linked,
        subject,
        glyph.name,
        draft,
        summary,
        !!question,
        tone,
        quick,
        item.actorName,
        item.actorOwner,
        item.peerOwner,
        decision,
        item.needsMe,
        peer,
        action,
        line,
        answer,
        status,
        stamp,
        item.spaceName,
      ])
      if (node.dataset.signature !== sig) {
        const isUpdate = !!node.dataset.signature
        node.dataset.signature = sig
        node.toggleAttribute('data-question', item.kind === 'ask' || !!item.questionKey)
        node.dataset.tone = tone
        node.dataset.draft = String(draft)
        node.dataset.decide = String(decision && !!item.needsMe)
        node.toggleAttribute('data-material', material)
        node.querySelector('.subject').textContent = subject || ''
        node.querySelector('.quick').lastChild.nodeValue =
          material ? '预览' : decision ? '查看' : draft ? '继续回复' : '回复'
        const changed = paintSymbol(node, glyph)
        if (changed) animateSymbol(node, index)
        identity(node.querySelector('.route bdi'), item.actorName, item.actorOwner)
        node.querySelector('i').textContent = material && !item.linked ? '查阅' : action
        node.querySelector('.focus-meta').textContent = material
          ? '查阅了 v' + item.version + (item.visits > 1 ? ' · ' + item.visits + ' 次' : '')
          : quick && subject ? '等你回复' : decision && subject ? '等你决定' : ''
        identity(node.querySelector('.route bdi:last-child'), peer, item.peerOwner)
        const detail = node.querySelector('.detail')
        detail.classList.toggle('excerpt', !!question)
        node.dataset.status = summary || ''
        node.dataset.quick = String(quick)
        detail.textContent = question && item.kind === 'reply' ? '问 · ' + line : line
        if (answer) {
          const q = document.createElement('span')
          q.className = 'question'
          q.textContent = '问 · ' + line
          const a = document.createElement('span')
          a.className = 'answer'
          a.textContent = '答 · ' + answer
          detail.replaceChildren(q, a)
        }
        node.querySelector('time').textContent = stamp
        node.title = [
          node.dataset.quick === 'true'
            ? draft
              ? '继续上次的草稿'
              : '在这里回复'
            : item.kind === 'file'
              ? item.version ? '在这里预览资料' : '打开资料'
              : decision && item.needsMe
                ? '在这里查看决策请求'
                : item.kind === 'attachment'
                  ? '打开附件'
                  : '查看原讨论',
          item.spaceName,
          item.actorName + ' ' + action + ' ' + (peer || ''),
          line,
          answer,
          question && status,
          at.toLocaleString('zh-CN'),
        ]
          .filter(Boolean)
          .join(' · ')
        if (changed && !reviewing && !motion && !preparing && !scrolling && !anchor && index < 4) {
          if (isUpdate && index === 0)
            effect(node.querySelector('.symbol'), { transform: ['scale(.94)', 'scale(1.03)', 'scale(1)'] }, 300)
          effect(node.querySelector('.copy'), { opacity: [0.74, 1] }, 180)
        }
      }
    }
    focusTrail()
    if (!reviewing) syncHalo()
    if (anchor) flow.scrollTop = anchor.offsetTop - anchorY
    if (keyboard && focused && !focused.isConnected) (flow.querySelector('button') || inbox).focus()
    else if (keyboard && focused && flow.contains(focused) && document.activeElement !== focused)
      focused.focus()
  }
  // Start with one conversation and its actual references. Other activity
  // stays in the same scroll view, so returning doesn't lose a reading position.
  const recent = get('.recent')
  let browsing = false
  let returnUntil = 0
  function focusTrail() {
    let related = true
    let extra = 0
    const first = flow.querySelector('button')
    for (const row of flow.querySelectorAll('button[data-row-key]')) {
      if (row !== first && !row.hasAttribute('data-linked')) related = false
      if (!related) extra++
      row.hidden = !browsing && !related
    }
    if (!extra) browsing = false
    recent.hidden = !extra
    recent.setAttribute('aria-expanded', String(browsing))
    recent.firstElementChild.textContent = browsing ? '收起动态' : '最近动态'
    panel.classList.toggle('browsing', browsing)
    preview.disabled = !previewOn && !flow.querySelector('[data-question]:not([hidden])')
    preview.title = previewOn ? '隐藏问答预览' : '显示问答预览（仅本次展开）'
  }
  function browse(show) {
    if (!expanded || reviewing || recent.hidden || browsing === show) return
    returnUntil = show ? 0 : performance.now() + 1700
    browsing = show
    flow.scrollTop = 0
    focusTrail()
    updateScrollActions()
    if (show) {
      for (const row of flow.querySelectorAll('button:not(:first-of-type):not([data-linked])'))
        effect(row, { opacity: [0, 1], translate: ['0 -5px', '0 0'] }, 175)
    }
    resize()
  }
  recent.onclick = () => browse(!browsing)
  flow.addEventListener('wheel', (e) => {
    if (!browsing && e.deltaY > 0 && !motion && flow.scrollHeight <= flow.clientHeight + 1) {
      e.preventDefault()
      browse(true)
    }
  }, { passive: false })
  function updateScrollActions() {
    const reading = !!projectId && flow.scrollTop > 3
    const label = reading && latest.dataset.new ? '有新动态' : '回到顶部'
    if (latest.lastChild.nodeValue !== label) latest.lastChild.nodeValue = label
    if (!reading) delete latest.dataset.new
    if (latest.hidden === reading) latest.hidden = !reading
    history.hidden = !projectId || reading || (!recent.hidden && !browsing)
    recent.classList.toggle('scrolled', reading)
  }
  latest.onclick = () => {
    if (keyboard) flow.querySelector('button')?.focus({ preventScroll: true })
    flow.scrollTo({ top: 0, behavior: reduced.matches ? 'instant' : 'smooth' })
  }
  function fadeOverflow() {
    updateScrollActions()
    flow.classList.toggle('more', flow.scrollHeight - flow.clientHeight - flow.scrollTop > 4)
  }
  flow.addEventListener('scroll', () => {
    fadeOverflow()
    clearTimeout(scrolling)
    flow.classList.add('scrolling')
    scrolling = setTimeout(() => {
      flow.classList.remove('scrolling')
      scrolling = null
    }, 130)
  }, { passive: true })
  function syncHalo() {
    const lead = flow.querySelector('button')
    root.style.setProperty(
      '--halo',
      lead ? getComputedStyle(lead).getPropertyValue('--tone').trim() || '#9695bc' : '#9695bc',
    )
  }
  function applyActivity(data) {
    if (!expanded) return
    if (data?.projectId && previous?.scope && previous.scope !== data.projectId) return
    if ((reading && reading.scope !== data?.projectId) ||
        (replying && data?.projectId && replying.scope !== data.projectId))
      stopReview()
    if (
      projectId &&
      projectId === data?.projectId &&
      data.items.some((item) => renderers.get(item.questionKey || item.key)?.dataset.eventKey !== item.key)
    ) {
      if (flow.scrollTop > 3) latest.dataset.new = 'true'
      else if (!scrolling) turnMark(false)
    }
    setScope(data?.projectName)
    projectId = data?.items?.length ? data.projectId : null
    activityHint = Math.min(4, data?.items?.length || 0)
    hint.hidden = true
    draftHint = previous?.action === 'draft' && data?.projectId === previous.scope ? data?.draft : null
    if (reading?.draftId && reading.draftId !== draftHint?.id) stopReview()
    const trail = activityTrail(data?.items || [])
    recentRead = trail.filter(row => row.kind === 'file' && row.file && row.version)
      .sort((a, b) => b.at - a.at)[0] || null
    if (replying?.reference && !trail.some(row =>
      row.key === replying.reference.key && row.version === replying.reference.version && row.kind === 'file'
    )) {
      replying.reference = null
      setReference(null)
      resize()
    }
    highlight = trail[0] || null
    drawActivity(trail)
    fadeOverflow()
    mode()
    fitActivity()
  }
  async function refreshActivity() {
    if (!expanded) return
    const token = ++loadId
    if (!projectId && activityHint) turnMark(true)
    try {
      const data = await window.__TAURI_INTERNALS__.invoke('notch_activity', { preview: previewOn })
      if (token !== loadId || !expanded) return
      if (!Array.isArray(data?.items)) return applyActivity(null)
      applyActivity(data)
    } catch {
      if (token === loadId && expanded) applyActivity(null)
    } finally {
      if (token === loadId) settleMark()
    }
  }
  window.addEventListener('notch-refresh', ({ detail }) => {
    syncScope(detail)
    if (!expanded) {
      activityHint = detail.activityRows || 0
      mode()
      return
    }
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(refreshActivity, 75)
  })
  function reviewVisible(visible) {
    if (visible) {
      turn?.cancel()
      heading.removeAttribute('title')
    }
    reviewing = visible
    root.classList.toggle('reviewing', visible)
    list.hidden = footer.hidden = visible
    sheet.hidden = back.hidden = choice.hidden = nav.hidden = !visible
    if (!visible) syncSpin()
    if (visible) heading.textContent = '项目决策'
    else mode()
    if (expanded && !motion) {
      // Keep the project and the outer shell stationary during navigation.
      // Only the incoming content moves. Never retain an outgoing private view.
      effect(visible ? body : flow, {
        opacity: [0.35, 1],
        translate: [visible ? '16px 0' : '-16px 0', '0 0'],
      }, 210)
    }
  }
  // A recent read is a convenience, not evidence for the question. Pin
  // the version at entry so an incoming event can't redirect a click.
  const reference = get('.reference')
  const lookup = get('.reference button')
  const excerpt = get('#reference-text')
  let recentRead = null
  let lookupToken = 0
  function closeExcerpt() {
    lookupToken++
    excerpt.hidden = true
    excerpt.textContent = ''
    lookup.setAttribute('aria-expanded', 'false')
  }
  function setReference(item) {
    closeExcerpt()
    reference.hidden = !item
    lookup.title = item ? item.actorName + ' 查阅了 ' + item.file + ' · v' + item.version : ''
    lookup.querySelector('bdi').textContent = item ? item.file.replace(/\.md$/i, '') : ''
    lookup.querySelector('span').textContent = item ? 'v' + item.version : ''
  }
  lookup.onclick = async () => {
    if (!replying?.ticket || !expanded || saving || reference.hidden) return
    if (!excerpt.hidden) {
      closeExcerpt()
      resize()
      article.scrollTop = 0
      return
    }
    const { scope, reference: item } = replying
    const token = ++lookupToken
    lookup.setAttribute('aria-expanded', 'true')
    excerpt.hidden = false
    progressLabel(excerpt, '正在读取此版本')
    resize()
    try {
      const text = await readExcerpt(scope, item)
      if (token !== lookupToken || !expanded || projectId !== scope) return
      excerpt.textContent = text.excerpt.trim() || '此版本没有文字内容。'
      if (text.truncated) excerpt.append('\n仅显示开头部分。')
    } catch {
      if (token !== lookupToken || !expanded) return
      excerpt.textContent = '这个版本暂时无法预览，请到资料库查看。'
    }
    await resize()
    if (token !== lookupToken || !expanded) return
    effect(excerpt, { opacity: [0.3, 1], translate: ['0 -4px', '0 0'] }, 160)
    const bottom = excerpt.offsetTop + excerpt.offsetHeight
    const top = Math.max(0, Math.min(reference.offsetTop, bottom - article.clientHeight + 6))
    article.scrollTo({ top, behavior: reduced.matches ? 'instant' : 'smooth' })
    if (keyboard) replyInput.focus({ preventScroll: true })
  }
  async function readExcerpt(scope, item) {
    const reading = { scope, key: item.key, version: item.version }
    const doc = await window.__TAURI_INTERNALS__.invoke('notch_activity', { reading })
    if (!doc?.path || String(doc.version) !== item.version || typeof doc.excerpt !== 'string') throw Error()
    return doc
  }
  function wipe() {
    setReference(null)
    reading = null
    panel.classList.remove('reading', 'replying')
    reuse.hidden = true
    reuse.disabled = false
    reuse.querySelector('span').textContent = '复制查阅指令'
    clearTimeout(lifetime)
    sequence++
    replying = null
    replyInput.value = replyHint.textContent = ''
    replyBox.hidden = sendReply.hidden = true
    replyInput.disabled = false
    article.setAttribute('aria-label', '当前决策')
    if (composing) {
      composing = false
      release(false)
    }
    card = chosen = null
    saving = false
    for (const el of [source, sender, body, context, result, stamp]) el.textContent = ''
    result.hidden = true
    result.classList.remove('success')
    result.removeAttribute('aria-label')
    get('.reviewNav span').textContent = ''
    article.scrollTop = 0
    rail.hidden = true
    sheet.classList.remove('above', 'below')
    read.hidden = yes.hidden = no.hidden = cancel.hidden = true
    prev.hidden = next.hidden = true
    draftState.hidden = true
    draftState.textContent = ''
    if (full.parentElement !== choice) draftState.after(full)
    full.textContent = '在 Kude 中查看'
    full.title = '在 Kude 中查看决策'
    full.hidden = false
    full.disabled = false
    prev.disabled = next.disabled = true
    back.disabled = false
  }
  function stopReview(resizePanel = true) {
    if (!reviewing) return
    wipe()
    reviewVisible(false)
    if (resizePanel && expanded) {
      resize()
      if (keyboard) firstAction().focus()
    }
  }
  function progressLabel(node, label) {
    const text = document.createElement('span')
    text.className = 'operation'
    text.textContent = label
    node.replaceChildren(text)
    return text
  }
  function outcome(message) {
    wipe()
    heading.textContent = '项目决策'
    result.hidden = false
    result.textContent = message
    resize()
    if (keyboard) back.focus()
    lifetime = setTimeout(() => stopReview(), 5000)
  }
  function controls() {
    if (reading) {
      scrollState()
      return
    }
    if (replying) {
      lookup.disabled = saving || !replying.ticket
      scrollState()
      sendReply.disabled = !replying.ticket || saving || !replyInput.value.trim()
      full.disabled = back.disabled = saving
      return
    }
    const confirming = chosen !== null
    if (card?.ticket)
      heading.textContent = confirming ? (chosen ? '确认通过请求？' : '确认驳回请求？') : '项目决策'
    yes.hidden = !card?.ticket || chosen === false
    no.hidden = !card?.ticket || chosen === true
    cancel.hidden = !confirming
    full.hidden = confirming
    back.disabled = cancel.disabled = saving
    prev.hidden = next.hidden = !(card?.total > 1)
    prev.disabled = confirming || !card?.index
    next.disabled = confirming || !card || card.index + 1 >= card.total
    yes.textContent = chosen === true ? (saving ? '提交中…' : '确认通过') : '通过'
    no.textContent = chosen === false ? (saving ? '提交中…' : '确认驳回') : '驳回'
    no.classList.toggle('danger', chosen === false)
    const unread = scrollState()
    read.hidden = !card?.ticket || !unread || saving
    if (!confirming) yes.hidden = no.hidden = !card?.ticket || unread
    yes.disabled = no.disabled = saving || unread || (confirming && performance.now() < confirmAfter)
    yes.title = no.title = unread ? '请先滚动读完正文' : ''
  }
  article.addEventListener('scroll', () => {
    if (card) controls()
    else scrollState()
  })
  // Request native focus in response to the click, never after a slow gateway round trip.
  let focusRequest = 0
  async function compose() {
    if (keyboard || !(replying || reading) || !expanded || saving) return
    const token = sequence,
      request = ++focusRequest
    const ok = await native({ kind: 'compose' }).catch(() => false)
    if (token !== sequence || !expanded || request !== focusRequest) {
      if (ok && !keyboard && !replying && !reading) await native({ kind: 'release', restore: false })
      return
    }
    composing = keyboard = !!ok
    if (!keyboard) return
    clearTimeout(timer)
    if (!replyBox.hidden) replyInput.focus({ preventScroll: true })
  }
  replyInput.addEventListener('pointerdown', compose)
  async function previewDraft(scope, draft) {
    if (!expanded || reviewing || previous?.scope !== scope || draftHint?.id !== draft.id) return
    wipe()
    const token = sequence
    reading = { scope, draftId: draft.id }
    reviewVisible(true)
    panel.classList.add('reading')
    heading.textContent = scopeTitle || '资料草稿'
    article.setAttribute('aria-label', '草稿说明')
    paintSymbol(portrait, reminderSymbol('draft'))
    portrait.dataset.tone = 'read'
    sender.textContent = draft.file.replace(/\.md$/i, '')
    source.textContent = draft.actorName || '资料草稿'
    full.hidden = true
    result.hidden = false
    progressLabel(result, '正在查看修改说明')
    resize()
    try {
      const info = await window.__TAURI_INTERNALS__.invoke('notch_activity', {
        draft: { scope, id: draft.id },
      })
      if (token !== sequence || !expanded) return
      if (info?.id !== draft.id || draftHint?.id !== draft.id || !info.note) throw Error()
      result.hidden = true
      result.replaceChildren()
      source.textContent = [draft.actorName, info.base ? '基于 v' + info.base : '新文档'].filter(Boolean).join(' · ')
      body.textContent = info.note.trim() + (info.truncated ? '…' : '')
      draftState.textContent = info.team ? '尚未共享给团队' : '本机草稿'
      draftState.hidden = false
      full.textContent = '打开草稿'
      full.title = '在资料库中查看完整草稿'
      full.hidden = false
    } catch {
      if (token !== sequence || !expanded) return
      result.textContent = '暂时无法查看说明，请在资料库中核对。'
      full.textContent = full.title = '在资料库中查看'
      full.hidden = false
    }
    await resize()
    if (token === sequence && keyboard) article.focus({ preventScroll: true })
  }
  async function loadMaterial(item) {
    if (!expanded || !projectId || reviewing) return
    wipe()
    const token = sequence
    const scope = projectId
    reading = { item, scope: projectId }
    reviewVisible(true)
    panel.classList.add('reading')
    heading.textContent = scopeTitle || '项目资料'
    article.setAttribute('aria-label', '资料预览')
    paintSymbol(portrait, activitySymbol(item))
    portrait.dataset.tone = 'read'
    root.style.setProperty('--halo', '#a7c9fa')
    sender.textContent = item.file.replace(/\.md$/i, '')
    source.textContent = item.actorName + ' 查阅了 v' + item.version
    full.textContent = full.title = '打开资料'
    result.hidden = false
    progressLabel(result, '正在读取此版本')
    resize()
    try {
      const doc = await readExcerpt(scope, item)
      if (token !== sequence || !expanded || scope !== projectId) return
      result.hidden = true
      result.textContent = ''
      body.textContent = doc.excerpt.trim() || '此版本没有文字内容。'
      reading.notice = doc.truncated ? '仅显示开头部分，打开资料查看全文。' : ''
      context.textContent = reading.notice
      reading.prompt = reuseRequest(doc.project, doc)
      reuse.hidden = false
    } catch {
      if (token !== sequence || !expanded) return
      result.textContent = '暂时无法预览此版本，请在资料库中查看。'
    }
    await resize()
    if (token === sequence && keyboard) article.focus({ preventScroll: true })
  }
  reuse.onclick = async () => {
    if (!reading?.prompt || !expanded || reuse.disabled) return
    const token = sequence
    const label = reuse.querySelector('span')
    reuse.disabled = true
    try {
      const copied = await native({ kind: 'copyInstruction', scope: reading.scope, text: reading.prompt })
      if (token !== sequence || !expanded) return
      if (!copied) throw Error()
      label.textContent = '已复制'
      if (context.textContent !== reading.notice) {
        context.textContent = reading.notice
        resize()
      }
      if (composing) {
        composing = false
        release(false)
        autoFold()
      }
      clearTimeout(lifetime)
      lifetime = setTimeout(() => {
        if (token === sequence) label.textContent = '复制查阅指令'
      }, 1800)
    } catch {
      if (token !== sequence || !expanded) return
      await compose()
      if (token !== sequence || !expanded) return
      label.textContent = '重试复制'
      const prompt = document.createElement('span')
      prompt.textContent = reading.prompt
      context.replaceChildren('无法写入剪贴板，请手动复制以下指令。\n', prompt)
      await resize()
      if (token !== sequence || !expanded) return
      article.scrollTop = article.scrollHeight
      window.getSelection()?.selectAllChildren(prompt)
    }
    reuse.disabled = false
  }
  async function loadReply(item) {
    if (!expanded || !projectId || reviewing) return
    const scope = projectId
    wipe()
    reviewVisible(true)
    heading.textContent = scopeTitle || '回复'
    panel.classList.toggle('replying', !!item.spaceName)
    focusIdentity(item)
    full.hidden = true
    article.setAttribute('aria-label', '原问题')
    result.hidden = false
    body.textContent = previewOn ? item.questionPreview || '' : ''
    result.hidden = !!body.textContent
    progressLabel(result, '正在打开问题')
    const token = sequence
    replying = { item, scope }
    // Fast native replies should go straight to the editor. Only grow for
    // the progress message if the request actually stalls.
    const pending = setTimeout(() => {
      if (token === sequence && expanded && !replying?.ticket) resize()
    }, 180)
    try {
      const [question] = await Promise.all([
        window.__TAURI_INTERNALS__.invoke('notch_reply', {
          scope,
          messageId: item.messageId,
          ticket: null,
          text: null,
        }),
        compose(),
      ])
      if (token !== sequence || !expanded) return
      if (!question.ticket) throw Error()
      replying.ticket = question.ticket
      replying.reference = recentRead
      setReference(recentRead)
      result.hidden = true
      result.replaceChildren()
      identity(sender, question.sender, item.actorOwner)
      source.textContent = question.space || question.project
      body.textContent = question.body
      replyInput.value = replyDrafts.get(draftKey(scope, item.messageId)) || ''
      // Keep navigation beside the sender and space. Only the send
      // button belongs in the editor. No controls overlay the header.
      get('.identity').append(full)
      full.textContent = '查看原讨论'
      full.title = '在 Kude 中打开这条消息'
      full.hidden = false
      replyBox.hidden = sendReply.hidden = false
      resize()
      effect(body, { opacity: [0.4, 1], translate: ['0 9px', '0 0'] }, 210)
      effect(replyBox, { opacity: [0, 1], translate: ['0 -8px', '0 0'] }, 205)
      replyHint.textContent = '仅回复提问者  ·  Ctrl + Enter 发送'
      controls()
      if (keyboard) replyInput.focus({ preventScroll: true })
      else replyHint.textContent = '点击输入框继续回复'
    } catch {
      if (token !== sequence) return
      wipe()
      focusIdentity(item)
      // A stale ticket still has an addressable original discussion.
      full.textContent = '查看原讨论'
      full.title = '在 Kude 中打开这条消息'
      replying = { item, scope }
      result.hidden = false
      result.textContent = '这里无法直接回复，请回到原讨论查看最新消息。'
      resize()
      autoFold()
    } finally {
      clearTimeout(pending)
    }
  }
  new ResizeObserver(() => {
    if (expanded && replying?.ticket && !replyBox.hidden && requestedHeight !== contentHeight()) resize()
  }).observe(replyInput)
  replyInput.oninput = () => {
    if (!replying) return
    const key = draftKey(replying.scope, replying.item.messageId)
    if (replyInput.value.trim()) replyDrafts.set(key, replyInput.value)
    else replyDrafts.delete(key)
    showDraft(replying.item, replying.scope)
    controls()
  }
  replyInput.onkeydown = (e) => {
    if (e.ctrlKey && e.key === 'Enter' && !e.isComposing && !e.repeat) {
      e.preventDefault()
      sendReply.click()
    }
  }
  sendReply.onclick = async () => {
    if (!expanded || !replying?.ticket || saving || !replyInput.value.trim()) return
    const { scope, item, ticket } = replying,
      token = sequence
    const messageId = item.messageId
    saving = replyInput.disabled = true
    controls()
    const delayed = setTimeout(() => {
      if (token !== sequence || !saving) return
      progressLabel(replyHint, '正在发送回复')
    }, 350)
    try {
      const r = await window.__TAURI_INTERNALS__.invoke('notch_reply', {
        scope,
        messageId,
        ticket,
        text: replyInput.value.trim(),
      })
      if (!r?.recorded) throw Error()
      if (token !== sequence) return
      replyDrafts.delete(draftKey(scope, messageId))
      showDraft(item, scope)
      confirmInline('已回复', item.actorOwner)
    } catch {
      if (token !== sequence) return
      saving = replyInput.disabled = false
      replyHint.textContent = '未确认发送结果，请回到原讨论核对。'
      replying.ticket = null
      controls()
    } finally {
      clearTimeout(delayed)
    }
  }
  function confirmInline(message, owner) {
    const question = body.textContent,
      from = sender.textContent,
      space = source.textContent
    wipe()
    identity(sender, from, owner)
    source.textContent = space
    body.textContent = question
    const declined = message === '已驳回'
    portrait.dataset.tone = declined ? 'declined' : 'reply'
    paintSymbol(portrait, activitySymbol({ status: declined ? 'rejected' : 'approved' }))
    root.style.setProperty('--halo', declined ? '#f0a2a2' : '#85d4b3')
    effect(portrait, { transform: ['scale(.8)', 'scale(1.07)', 'scale(1)'] }, 310)
    heading.textContent = scopeTitle || 'Kude'
    result.classList.add('success')
    result.textContent = message
    result.setAttribute('aria-label', message + ' · ' + from)
    result.hidden = false
    resize()
    effect(result, { opacity: [0, 1] }, 160)
    full.hidden = true
    refreshActivity()
    lifetime = setTimeout(() => {
      stopReview()
      autoFold()
    }, 1260)
  }
  async function loadCard(index, messageId) {
    wipe()
    reviewVisible(true)
    result.hidden = false
    focusIdentity(decisionOwners.get(messageId), true)
    const progress = progressLabel(result, '正在加载决策')
    const token = sequence
    lifetime = setTimeout(() => stopReview(), 90000)
    try {
      const [data] = await Promise.all([
        window.__TAURI_INTERNALS__.invoke('notch_review', {
          index,
          messageId,
          ticket: null,
          approved: null,
        }),
        resize(),
      ])
      if (sequence !== token) return
      progress.remove()
      if (messageId && messageId !== data.target) {
        outcome('请求已变动，请返回重新查看。')
        return
      }
      card = data
      get('.reviewNav span').textContent = card.total > 1 ? card.index + 1 + ' / ' + card.total : ''
      if (card.full) {
        result.textContent = '这项决策需要查看更多上下文，请在 Kude 核对。'
        controls()
        if (keyboard) full.focus()
        return
      }
      result.hidden = true
      source.textContent = card.space || card.project
      card.senderOwner = decisionOwners.get(card.target)?.actorOwner
      identity(sender, card.sender, card.senderOwner)
      stamp.textContent = new Date(card.createdAt).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
      body.textContent = card.body
      context.textContent = '只回复你的决定，不会授权执行。'
      article.scrollTop = 0
      await resize()
      if (sequence !== token) return
      controls()
      if (!motion) effect(body, { opacity: [0.55, 1] }, 150)
      if (keyboard) article.focus({ preventScroll: true })
    } catch {
      if (sequence === token) outcome('无法打开这项请求，请在待办与跟进查看最新状态。')
    }
  }
  async function decide(event, approved) {
    if (
      !event.isTrusted ||
      !card?.ticket ||
      saving ||
      article.scrollHeight - article.clientHeight - article.scrollTop > 3
    )
      return
    if (chosen === null) {
      chosen = approved
      confirmAfter = performance.now() + 380
      controls()
      // A repeated key or double click must not confirm an item by accident.
      const token = sequence
      yes.disabled = no.disabled = true
      if (keyboard) cancel.focus()
      setTimeout(() => {
        if (sequence === token && chosen === approved) controls()
      }, 400)
      return
    }
    if (chosen !== approved || event.detail > 1 || performance.now() < confirmAfter) return
    saving = true
    controls()
    const token = sequence
    const delayed = setTimeout(() => {
      if (token === sequence && saving) progressLabel(context, '正在提交决定')
    }, 350)
    try {
      const reply = await window.__TAURI_INTERNALS__.invoke('notch_review', {
        index: card.index,
        ticket: card.ticket,
        approved,
      })
      if (token !== sequence) return
      if (!reply?.recorded) return outcome('尚未收到确认，请到待办与跟进核对处理记录。')
      confirmInline(approved ? '已通过' : '已驳回', card.senderOwner)
    } catch {
      if (token === sequence) outcome('未能确认结果。请在待办与跟进核对处理记录。')
    } finally {
      clearTimeout(delayed)
    }
  }
  back.onclick = () => stopReview()
  full.onclick = () => {
    if (reading?.draftId) {
      const { scope, draftId } = reading
      stopReview(false)
      if (draftHint?.id === draftId) openTask(scope, 'draft', draftId)
      if (pinned) resize()
      return
    }
    if (replying || reading) {
      const item = (replying || reading).item
      stopReview(false)
      visit(item)
      if (pinned) resize()
      return
    }
    const id = card?.target
    stopReview(false)
    open(0, id)
    if (pinned) resize()
  }
  cancel.onclick = () => {
    chosen = null
    controls()
    if (keyboard) article.focus()
  }
  prev.onclick = () => loadCard(card.index - 1)
  next.onclick = () => loadCard(card.index + 1)
  yes.onclick = (e) => decide(e, true)
  no.onclick = (e) => decide(e, false)
  window.addEventListener('notch-clear', () => {
    replyDrafts.clear()
    if (previous) {
      previous.action = null
      previous.scope = null
    }
    activityHint = 0
    forget()
    stopReview()
    if (expanded) resize().then(refreshActivity)
  })

  // Measure once when the content changes. Only the resulting clip moves.
  function contentHeight() {
    if (!expanded) return undefined
    if (reviewing) {
      let last = 0
      for (const child of article.children) {
        if (child.offsetHeight) last = child.offsetTop + child.offsetHeight
      }
      const composeHeight = replyBox.hidden
        ? choice.offsetHeight
          ? choice.offsetHeight + 5
          : 0
        : replyBox.offsetHeight + 24
      return Math.max(140, Math.min(320, 42 + last + 14 + composeHeight))
    }
    if (!showing()) return Math.min(320, 96 + 56 * Math.max(1, available().length))
    const toolbar = list.classList.contains('inline') || !list.offsetHeight ? 0 : list.offsetHeight + 8
    const measured = [...flow.querySelectorAll('button')].reduce(
      (height, node) => height + node.offsetHeight,
      0,
    )
    if (hasTask() && !projectId) return 124
    const estimate = 70
    return Math.min(320, 82 + toolbar + (measured || estimate))
  }
  async function resize(animate = true, opening = false) {
    const token = ++revision
    const current = sample()
    requestedRows = lines()
    requestedAnswers = answerLines()
    requestedHeight = contentHeight()
    const model = await native({
      kind: 'layout',
      height: requestedHeight,
      rows: requestedRows,
      answers: requestedAnswers,
      review: reviewing && !result.classList.contains('success'),
      start: current ? {
        width: Math.round(current.width), height: Math.round(current.height), radius: Math.round(current.radius),
      } : null,
      expanded,
      animate: animate && !reduced.matches,
      ratio: window.devicePixelRatio,
    })
    if (token !== revision || !model) return
    position(model)
    if (opening && expanded && !reviewing && !motion) {
      // Only a visible, expanded native scene can request the activity.
      // Measure the live rows before the first keyframe. Never wait on a
      // slow gateway or keep private text around while the Notch is folded.
      preparing = token
      panel.style.width = model.target.width + 'px'
      let deadline
      try {
        await Promise.race([
          refreshActivity(),
          new Promise((resolve) => { deadline = setTimeout(resolve, 48) }),
        ])
      } finally {
        clearTimeout(deadline)
        if (preparing === token) preparing = 0
      }
      if (token !== revision || !expanded) return
      if (requestedHeight !== contentHeight()) return resize(animate)
    } else if (opening && expanded) refreshActivity()
    layout(model)
  }
  function setPin(active) {
    pinned = active
    pin.setAttribute('aria-pressed', String(active))
    pin.setAttribute('aria-label', active ? '取消固定' : '固定展开')
    pin.title = active ? '取消固定，移开后自动收起' : '保持展开，直到手动收起'
  }
  function release(restore) {
    if (!keyboard) return
    keyboard = false
    native({ kind: 'release', restore })
  }
  async function expand(next, automatic = false, quick = false) {
    clearTimeout(timer)
    if (expanded === next || (!next && replying && saving)) return
    manualFold = !next && !automatic
    fastFold = !next && quick
    reversing = !next && automatic
    expanded = next
    if (!next) {
      // Leave the current document in place until the silhouette has closed.
      // Replacing it with the list on pointer-leave flashes a different page.
      if (reviewing && chosen !== null && !saving) {
        chosen = null
        controls()
      }
      setPin(false)
      release(!composing)
    }
    if (next) {
      mode()
      hint.hidden = !showing() || !!projectId || hasTask()
      if (!hint.hidden) {
        hint.replaceChildren(...Array.from({ length: 1 }, () => {
          const row = document.createElement('span')
          row.className = 'skeleton'
          return row
        }))
      }
    } else {
      ++loadId
      settleMark()
      clearTimeout(refreshTimer)
    }
    await resize(true, next)
  }
  // When a control folds away under the pointer, give it time to return
  // to the active item. An intentional leave on a settled panel stays brisk.
  function autoFold(delay = reviewing ? 750 : Math.max(315, returnUntil - performance.now())) {
    clearTimeout(timer)
    if (expanded && !drag && !seek && !hovered && !pinned && !keyboard)
      timer = setTimeout(() => expand(false, true), delay)
  }
  async function reveal(focus) {
    await expand(true)
    if (focus && expanded) {
      keyboard = await native({ kind: 'focus' })
      if (keyboard && expanded) (reviewing ? article : firstAction()).focus({ preventScroll: true })
      else if (keyboard) release(true)
    }
    autoFold(5000)
  }
  root.addEventListener('mouseenter', () => {
    hovered = true
    returnUntil = 0
    clearTimeout(timer)
    if (!expanded && !drag && !manualFold) {
      // If the pointer slips off the panel during an automatic fold,
      // reverse from the current geometry without a second hover delay.
      if (root.classList.contains('moving')) {
        if (reversing) expand(true)
      } else {
        timer = setTimeout(() => expand(true), 125)
      }
    }
  })
  root.addEventListener('mouseleave', () => {
    hovered = false
    autoFold()
  })
  collapsed.onclick = () => {
    if (!ignoreClick) expand(true)
  }
  fold.onclick = () => expand(false)
  pin.onclick = () => {
    if (!expanded) return
    setPin(!pinned)
    autoFold()
  }
  function open(category, decision) {
    if (!expanded) return
    if (!pinned) expand(false)
    else release(false)
    native({ kind: 'open', category, decision })
  }
  const shortcuts = {
    relay: ['检查连接', '打开项目设置'],
    backlog: ['查看队列', '消息已保存在本机'],
    queued: ['查看队列', '查看未送达的消息'],
    review: ['查看提问', '发送前确认内容和接收人'],
    lookup: ['选择资料', '选择可查阅的版本'],
    hold: ['查看会话', '等会话空闲后再提醒'],
    offers: ['整理成果', '选择值得分享的内容'],
    draft: ['查看草稿', '确认后才会共享到项目'],
    handoff: ['查看交接', '核对摘要并选择会话'],
  }
  // The reason the user opened Notch takes precedence over unrelated history.
  // Show scoped metadata only. Drafts and handoffs never send their bodies here.
  const task = document.getElementById('event').content.firstElementChild.cloneNode(true)
  task.className = 'task'
  task.querySelector('.quick').replaceChildren()
  task.querySelector('time').remove()
  task.querySelector('.jump').remove()
  task.addEventListener('pointerenter', () => animateSymbol(task))
  function updateTask() {
    const visible = expanded && hasTask()
    root.classList.toggle('task-only', visible && !projectId)
    if (!visible) {
      task.onclick = null
      task.querySelector('.subject').textContent = ''
      task.querySelector('.route bdi').textContent = ''
      task.querySelector('.detail').textContent = ''
      task.remove()
      return
    }
    const { action, scope, label } = previous
    const [verb, explanation] = shortcuts[action]
    task.dataset.action = action
    task.dataset.tone =
      ['hold', 'queued', 'backlog', 'relay'].includes(action)
        ? 'waiting'
        : action === 'draft' || action === 'offers' ? 'read' : 'attention'
    const draft = action === 'draft' && draftHint?.id && draftHint.file ? draftHint : null
    task.querySelector('.subject').textContent = draft?.actorName ? draft.file : ''
    const count = Number(label.match(/\d+$/)?.[0] || 0)
    const summary = count > 1 ? label.replace(/\s+\d+$/, '') + ' · ' + count : label.replace(/\s+1$/, '')
    identity(task.querySelector('.route bdi'), draft?.actorName || summary, draft?.actorOwner)
    task.querySelector('.route i').textContent = draft?.actorName ? '拟好草稿' : ''
    task.querySelector('.detail').textContent = draft?.file || explanation
    task.querySelector('.quick').textContent = draft ? '查看说明' : verb
    task.title = draft ? '查看这份草稿的修改说明' : verb + ' · 在 Kude 中打开'
    task.onclick = () => draft ? previewDraft(scope, draft) : openTask(scope, action)
    if (!task.isConnected) flow.prepend(task)
    if (paintSymbol(task, reminderSymbol(action))) animateSymbol(task, 0)
  }
  async function openTask(scope, action, draftId) {
    if (!expanded || reviewing || !hasProject || previous?.scope !== scope || previous?.action !== action)
      return
    await native({ kind: 'offers', scope, action, ...(draftId ? { draftId } : {}) })
    if (!pinned) expand(false)
    else release(false)
  }
  function primaryAction() {
    const action = hasProject && previous?.action
    const shortcut = previous?.count && shortcuts[action]
    const connect = action === 'connect' && !showing()
    inbox.hidden = hasTask()
    const focus = hasProject && (!previous?.count || singleInlineAction()) && !shortcut && highlight
    if (focus && (focus.messageId || focus.file)) {
      inbox.dataset.action = 'origin'
      inbox.firstChild.nodeValue =
        focus.kind === 'file'
          ? '打开资料'
          : focus.kind === 'attachment'
            ? '查看附件'
            : focus.kind === 'decision'
              ? '查看原讨论'
              : focus.kind === 'reply'
                ? '查看回复'
                : '查看讨论'
      inbox.title = inbox.firstChild.nodeValue
      return
    }
    inbox.dataset.action = shortcut ? 'offers' : connect ? 'connect' : 'open'
    inbox.firstChild.nodeValue = !hasProject
      ? '打开 Kude'
      : shortcut?.[0] || (connect ? '接入会话' : '打开待办与跟进')
    inbox.title = shortcut?.[1] || inbox.firstChild.nodeValue
  }
  inbox.onclick = async () => {
    const kind = inbox.dataset.action
    if (kind === 'origin') return highlight && visit(highlight)
    if (kind === 'offers') return openTask(previous.scope, previous.action)
    if (kind !== 'connect') return open()
    if (!expanded || reviewing || !hasProject) return
    await native({ kind })
    if (!pinned) expand(false)
    else release(false)
  }
  rows.forEach(
    (node, i) =>
      (node.onclick = (e) => {
        if (e.isTrusted && expanded) {
          if (i === 0) loadCard(0)
          else open(i)
        }
      }),
  )
  document.addEventListener('contextmenu', (event) => event.preventDefault())
  document.addEventListener('keydown', (event) => {
    if (!expanded || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.isComposing || (event.target === replyInput && !['Tab', 'Escape'].includes(event.key))) return
    if (event.key === 'Escape') {
      event.preventDefault()
      if (!excerpt.hidden && !saving) {
        lookup.click()
        replyInput.focus({ preventScroll: true })
      } else if (chosen !== null && !saving) cancel.click()
      else if (reviewing && !saving) stopReview()
      else if (browsing && !reviewing) {
        browse(false)
        if (keyboard) firstAction().focus({ preventScroll: true })
      } else if (!saving) expand(false, false, true)
      return
    }
    if (event.repeat && ['Enter', ' '].includes(event.key)) {
      event.preventDefault()
      return
    }
    const items = [...panel.querySelectorAll('button,article,textarea')].filter(
      (el) => !el.disabled && el.getClientRects().length,
    )
    if (document.activeElement === article && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
      return
    const at = items.indexOf(document.activeElement)
    const dir =
      event.key === 'Tab'
        ? event.shiftKey
          ? -1
          : 1
        : event.key === 'ArrowDown'
          ? 1
          : event.key === 'ArrowUp'
            ? -1
            : 0
    const next = dir
      ? (at + dir + items.length) % items.length
      : event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : -1
    if (next < 0) return
    event.preventDefault()
    items[next].focus()
  })
  window.addEventListener('blur', () => {
    focusRequest++
    if (!keyboard) return
    release(false)
    autoFold()
  })

  // No animation runs while idle. Update only changed numbers, and animate
  // the remaining rows from their previous positions when a category leaves.
  const effects = new WeakMap()
  function effect(node, frames, duration = 210, delay = 0) {
    if (reduced.matches) return
    effects.get(node)?.cancel()
    effects.set(
      node,
      node.animate(frames, {
        duration,
        delay,
        fill: delay ? 'backwards' : 'none',
        easing: 'cubic-bezier(.18,.76,.24,1)',
      }),
    )
  }
  function roll(node, change) {
    effect(node, {
      opacity: [0.32, 1],
      transform: ['translateY(' + (change >= 0 ? 3 : -3) + 'px)', 'translateY(0)'],
    })
  }
  function countChanged(summaryData) {
    const {
      count,
      values,
      compactWidth,
      compactLabel,
      compactTone,
      compactGlyph,
      compactAction: action,
      scope,
    } = summaryData
    syncScope(summaryData)
    const first = previous === null
    const change = count - (previous?.count || 0)
    const positions = rows.map((row) => (row.hidden ? null : row.offsetTop))
    const oldFocus = document.activeElement
    const label = compactLabel || (count ? '待处理 ' + amount(count) : '协作')
    const tone = compactTone || (count ? 'attention' : 'quiet')
    const symbol = compactGlyph || (tone === 'read' ? 'file' : ['waiting','online','reply'].includes(tone) ? tone : 'quiet')
    const busy = tone === 'working'
    const accessible = symbol === 'file' && !label.startsWith('查阅') && !busy ? '查阅资料，' + label : label
    if (
      first ||
      change ||
      previous.label !== label ||
      signal.dataset.symbol !== symbol ||
      signal.dataset.tone !== tone ||
      previous.compactWidth !== compactWidth
    ) {
      root.classList.toggle('pending', count > 0)
      status.textContent = count ? label.replace(/\s+\d+\+?$/, '') : label
      counter.textContent = count ? amount(count) : ''
      counter.hidden = !count
      if (busy) turn?.cancel()
      else if (root.classList.contains('busy')) finishSpin()
      root.classList.toggle('busy', busy)
      if (busy) heading.dataset.operation = label
      else delete heading.dataset.operation
      signal.hidden = !!count || (tone !== 'quiet' && tone !== 'online')
      signal.dataset.tone = tone
      signal.dataset.symbol = symbol
      status.classList.remove('sweep')
      // Native and WebView use one measured width. In a stand-alone preview
      // the intrinsic size provides the same padding without native metrics.
      collapsed.style.width = 'max-content'
      folded.width = Math.min(view.canvas.width, compactWidth || Math.ceil(collapsed.offsetWidth / 2) * 2)
      collapsed.style.width = folded.width + 'px'
      collapsed.setAttribute('aria-label', '展开悬浮窗，' + accessible)
      badge.hidden = !count
      badge.textContent = count ? amount(count) : ''
      if (!first) {
        if (!expanded) {
          roll(status, change)
          if (!signal.hidden) effect(signal, {opacity:[0.45,1], transform:['translateY(1px) scale(.86)','none']},230)
          if (change > 0) effect(counter, { transform: ['scale(.94)', 'scale(1)'] }, 260)
        } else if (count && change) roll(badge, change)
      }
      if (!first && !expanded && !busy && (symbol === 'file' || symbol === 'reply')) {
        status.classList.add('sweep')
        status.onanimationend = () => status.classList.remove('sweep')
      }
      compactLeft = placeholder.offsetLeft - 2
      syncSpin()
      paint()
    }
    const summary = []
    rows.forEach((node, i) => {
      const n = values[i]
      node.hidden = !n
      const number = node.querySelector('strong')
      number.textContent = n ? amount(n) : ''
      if (!n) return
      const title = node.querySelector('.long-label').textContent
      node.setAttribute('aria-label', title + '，' + amount(n) + ' 项')
      summary.push(title + ' ' + amount(n) + ' 项')
      const delta = n - (previous?.values[i] || 0)
      if (delta && expanded && !first && positions[i] !== null) roll(number, delta)
    })
    empty.hidden = summary.length > 0
    fitCategories()
    if (!count) {
      const icon =
        tone === 'waiting'
          ? 'M12 6.5V12l3.6 2.1'
          : tone === 'quiet' && label !== '协作'
            ? 'M12 11v5m0-9v.1'
            : 'm8 12 3 3 5-6'
      empty.querySelector('path').setAttribute('d', icon)
      empty.querySelector('span').textContent =
        !hasProject && label === '协作'
          ? '打开项目，查看协作动态'
          : shortcuts[action]?.[1] ||
            (tone === 'online' && !label.startsWith('新答复')
              ? label + ' · 暂无待办'
              : inactive[label] || label)
    }
    reader.textContent = summary.join('，') || accessible
    if (expanded && !first) {
      rows.forEach((node, i) => {
        if (node.hidden) return
        const entering = positions[i] === null
        const delta = entering ? 6 : positions[i] - node.offsetTop
        if (delta && !list.classList.contains('inline'))
          effect(
            node,
            { opacity: [entering ? 0 : 0.7, 1], transform: ['translateY(' + delta + 'px)', 'translateY(0)'] },
            245,
          )
      })
      if (!empty.hidden) effect(empty, { opacity: [0, 1], transform: ['translateY(5px)', 'translateY(0)'] })
      if (keyboard && rows.includes(oldFocus) && oldFocus.hidden) firstAction().focus()
    }
    const newDraft =
      action === 'draft' &&
      (previous?.action !== action || previous.label !== label || previous.scope !== scope)
    if (newDraft || action !== 'draft') draftHint = null
    previous = { count, values, label, compactWidth, action, scope }
    if (reading?.draftId && action !== 'draft') stopReview()
    if (newDraft && expanded) {
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(refreshActivity, 75)
    }
    mode()
  }

  // A fixed surface and one document timeline for the silhouette and every
  // content layer. No layout reads, IPC, or style writes on animation frames.
  const clamp = (x) => Math.min(1, Math.max(0, x))
  const smooth = (x) => ((x = clamp(x)), x * x * (3 - 2 * x))
  const folded = { width: collapsed.offsetWidth, height: 30, radius: 15 }
  let view = { cx: 177, cy: 0, canvas: { width: 354, height: 320 } }
  function bounds(size) {
    const { cy, canvas } = view
    const cx = Math.abs(view.cx - canvas.width / 2) < 1 ? canvas.width / 2 : view.cx
    const x = Math.max(0, Math.min(canvas.width - size.width, cx - size.width / 2))
    const y = Math.max(0, Math.min(canvas.height - size.height, cy))
    return { x, y }
  }
  function outline(size) {
    const { x, y } = bounds(size)
    const w = size.width,
      h = size.height
    const n = (v) => Number(v.toFixed(2))
    const r = Math.min(size.radius, h / 2)
    // The native clip never grows beyond the destination. Let the shoulder
    // settle inside that envelope, including next to a monitor edge.
    const wing = view.floating ? 0 : 7 + 4 * progress(size) - (size.give || 0)
    const left = x + wing,
      right = x + w - wing,
      bottom = y + h
    // Continuous arc shoulders when docked. Floating uses the same path
    // topology so that the compositor can interpolate every keyframe.
    const top = view.floating ? r : wing
    const start = view.floating ? left + r : x
    const end = view.floating ? right - r : x + w
    const k = 0.552285
    const pt = (a, b) => n(a) + ' ' + n(b)
    const dir = view.floating ? 1 : -1
    return (
      'path("M' +
      pt(start, y) +
      ' H' +
      n(end) +
      ' C' +
      pt(end + dir * k * top, y) +
      ' ' +
      pt(right, y + top * (1 - k)) +
      ' ' +
      pt(right, y + top) +
      ' V' +
      n(bottom - r) +
      ' C' +
      pt(right, bottom - r * (1 - k)) +
      ' ' +
      pt(right - r * (1 - k), bottom) +
      ' ' +
      pt(right - r, bottom) +
      ' H' +
      n(left + r) +
      ' C' +
      pt(left + r * (1 - k), bottom) +
      ' ' +
      pt(left, bottom - r * (1 - k)) +
      ' ' +
      pt(left, bottom - r) +
      ' V' +
      n(y + top) +
      ' C' +
      pt(left, y + top * (1 - k)) +
      ' ' +
      pt(start - dir * k * top, y) +
      ' ' +
      pt(start, y) +
      ' Z")'
    )
  }
  const translate = (x, y) => 'translate(' + x.toFixed(3) + 'px,' + y.toFixed(3) + 'px)'
  function layers() {
    // Align the visible paths, including the mark's transparent viewBox rim.
    const header = get('header')
    const headerLeft = parseFloat(getComputedStyle(header).paddingLeft) - 2
    const scaleAt = (p) => 0.978 + 0.022 * smooth((p - 0.26) / 0.6)
    const inset = (f, p) => (expandedWidth * scaleAt(p) - f.width) / 2
    // Reveal from the centre. Only the title can ride the moving left
    // shoulder. Fit all other controls inside both shoulders until settled.
    const fit = (f) => Math.min(1, f.width / expandedWidth)
    const room = (f) => smooth(1 - (expandedWidth - f.width) / 160)
    const lift = (f, p) => Math.min(17, (1 - p) * 54, Math.max(0, expandedHeight - f.height) * .42)
    return [
      [root, (f) => ({ clipPath: outline(f) })],
      [
        collapsed,
        (f, p) => ({
          opacity: 1 - smooth(p / 0.55),
          // Keep the label beside the moving mark while the strip grows.
          transform: translate(bounds(f).x, bounds(f).y),
          clipPath: 'inset(0 ' + (Math.max(0, folded.width - f.width) + 16) + 'px 0 0)',
        }),
      ],
      [
        mark,
        (f, p) => {
          const { x, y } = bounds(f)
          return {
            transform:
              translate(x + compactLeft + (headerLeft - compactLeft) * p, y + 5 + 6 * p) +
              ' scale(' +
              (0.8 + 0.1 * p) +
              ')',
          }
        },
      ],
      [
        panel,
        (f, p) => {
          const { x, y } = bounds(f)
          const scale = scaleAt(p)
          return {
            opacity: smooth((p - 0.36) / 0.41),
            transform: translate(x - inset(f, p), y) + ' scale(' + scale + ')',
          }
        },
      ],
      [
        header,
        (f, p) => ({
          transform: translate(inset(f, p) / scaleAt(p), 0),
        }),
      ],
      ...[...header.children].filter(node => !node.matches('h1,.brand'))
        .map(node => [node, (f, p) => ({
          opacity: room(f),
          translate: (-2 * inset(f, p) / scaleAt(p)).toFixed(2) + 'px 0',
        })]),
      ...[flow, list, sheet, replyBox, choice].map(node => [node, (f, p) => ({
        ...(node === flow ? {
          // Keep the moving action shelf clear when revealing history.
          clipPath: 'inset(0 0 ' + Math.max(0, p === 1 && browsing ? expandedHeight - f.height - 4 : 0).toFixed(1) + 'px)',
        } : {}),
        opacity: room(f),
        transform: translate(0, -lift(f, p) + (f.give || 0) * 0.42) +
          ' scale(' + fit(f) / scaleAt(p) + ')',
      })]),
      [
        footer,
        (f, p) => {
          const gap = expandedHeight - f.height / scaleAt(p)
          // Never let the shelf slide over the last row during a reveal.
          return {
            opacity: p === 1 ? 1 : Math.min(room(f), smooth(1 - gap / 48)),
            transform: 'scale(' + fit(f) / scaleAt(p) + ')',
            translate: '0 ' + (-gap).toFixed(2) + 'px',
          }
        },
      ],
    ]
  }
  function progress(f) {
    if (f.height <= folded.height) return 0
    // Narrow monitors can clamp the strip and panel to the same width.
    const span = expandedWidth - folded.width
    if (span <= 1) return clamp((f.height - folded.height) / Math.max(1, expandedHeight - folded.height))
    return clamp((f.width - folded.width) / span)
  }
  function paint() {
    if (!frame || motion) return
    for (const [node, style] of layers()) Object.assign(node.style, style(frame, progress(frame)))
  }
  function sample() {
    if (!motion) return frame
    const t = clamp((motion.lead.currentTime || 0) / motion.duration)
    return motion.at(t)
  }
  function layout({ generation, target, animate }) {
    const start = sample() || target
    const elapsed = motion?.lead.currentTime || 0
    const prior = motion?.at(Math.max(0, elapsed - 4) / motion.duration)
    const velocity = (key) =>
      prior && elapsed > 0 ? (start[key] - prior[key]) / Math.min(4, elapsed) : 0
    // Late content may correct the native row estimate mid-reveal. Keep
    // the original timeline and continue the remaining curve from here.
    const tail = expanded && !reviewing && motion?.revealing
      ? clamp((motion.lead.currentTime || 0) / motion.duration)
      : 0
    const remaining = tail && motion.duration * (1 - tail)
    if (motion) for (const a of motion.animations) a.cancel()
    motion = null
    const opening = expanded,
      sameWidth = start.width === target.width
    const distance = Math.max(
      Math.abs(target.width - start.width) / Math.max(1, expandedWidth - folded.width),
      Math.abs(target.height - start.height) / 290,
    )
    const instant = !animate || reduced.matches || !frame || distance === 0
    root.classList.toggle('expanded', opening)
    root.classList.toggle('instant', instant)
    root.classList.toggle('moving', !instant)
    panel.inert = !opening
    collapsed.inert = opening
    collapsed.setAttribute('aria-expanded', String(opening))
    if (opening) {
      expandedWidth = target.width
      expandedHeight = target.height
      panel.style.width = target.width + 'px'
      panel.style.height = target.height + 'px'
      fitCategories()
    }
    function finish() {
      const done = motion
      motion = null
      frame = target
      manualFold = false
      fastFold = false
      paint()
      if (done) for (const a of done.animations) a.cancel()
      root.classList.remove('moving')
      syncSpin()
      if (reviewing && card) controls()
      else if (!reviewing && opening) fadeOverflow()
      native({ kind: 'frame', generation, frame, done: true })
      if (!opening) {
        stopReview(false)
        forget()
        flow.scrollTop = 0
      } else fitActivity()
    }
    if (instant) {
      finish()
      return
    }
    const duration = remaining ? Math.max(115, remaining)
      : start.height === folded.height && !opening
        ? 205
        : (fastFold ? 165 : sameWidth ? 245 : opening ? 375 : 250) *
          (0.42 + 0.58 * Math.sqrt(clamp(distance)))
    const reveal = opening && !sameWidth && !reviewing
    // Independent damped axes. Stop at the first peak and normalise
    // inside the native hit mask. A follow-up measurement inherits velocity.
    function axis(key, rate, damping = 1) {
      const delta = target[key] - start[key]
      if (!delta) return () => target[key]
      const speed = Math.max(0, Math.min(rate, velocity(key) * duration / delta))
      const decay = damping * rate
      const w = rate * Math.sqrt(1 - damping * damping)
      const peak = w ? Math.atan2(w * speed, rate * rate - decay * speed) : 0
      const curve = (t) => {
        if (!w) return 1 - (1 + (rate - speed) * t) * Math.exp(-rate * t)
        const x = Math.min(t, (Math.PI - peak) / w)
        return 1 - Math.exp(-decay * x) * (Math.cos(w * x) + (decay - speed) * Math.sin(w * x) / w)
      }
      const end = curve(1)
      return (t) => start[key] + delta * curve(t) / end
    }
    const width = reveal ? axis('width', 7.25, .85) : axis('width', 6.5)
    const height = reveal ? axis('height', 7.1, .88) : axis('height', 6.15)
    const radius = axis('radius', 6.5)
    const give = reveal && !remaining && !view.floating ? Math.min(2.8, distance * 3) : 0
    function at(t) {
      if (t === 1) return target
      return {
        width: width(t), height: height(t), radius: radius(t),
        give: (start.give || 0) * (1 - smooth(t * 2)) +
          give * smooth((t - 0.35) / 0.33) * smooth((1 - t) / 0.32),
      }
    }
    const samples = Array.from({ length: 49 }, (_, i) => at(i / 48))
    const animations = layers()
      .map(([node, style]) => {
        const keys = samples.map((f) => style(f, progress(f)))
        Object.assign(node.style, keys.at(-1))
        if (JSON.stringify(keys[0]) === JSON.stringify(keys.at(-1))) return null
        return node.animate(keys, { duration, fill: 'both', easing: 'linear' })
      })
      .filter(Boolean)
    if (!animations.length) {
      finish()
      return
    }
    const lead = animations[0]
    motion = { lead, animations, duration, at, revealing: reveal }
    lead.finished.then(
      () => {
        if (motion?.lead === lead) finish()
      },
      () => {},
    )
  }
  window.addEventListener('notch-count', ({ detail }) => {
    if (reviewing && !saving && card && previous?.values[0] !== detail.values[0])
      outcome('待办已更新，请重新查看。')
    const before = Math.max(1, available().length)
    if (!expanded) activityHint = detail.activityRows || 0
    const oldWidth = folded.width
    countChanged(detail)
    if (!expanded && frame && folded.width !== oldWidth) {
      resize()
      return
    }
    if (!motion) paint()
    if (expanded && !reviewing && !showing() && before !== Math.max(1, available().length)) resize()
    else fitActivity()
  })
  window.addEventListener('notch-reveal', ({ detail }) => {
    syncSpin()
    if (!presented) pendingReveal = !!pendingReveal || !!detail?.keyboard
    else reveal(detail?.keyboard)
  })
  window.addEventListener('notch-reflow', () => resize(false))
  function watchScale() {
    matchMedia('(resolution: ' + window.devicePixelRatio + 'dppx)').addEventListener(
      'change',
      () => {
        watchScale()
        if (frame) resize(false)
      },
      { once: true },
    )
  }
  watchScale()
  native({ kind: 'ready' }).then(async (initial) => {
    if (!initial) return
    activityHint = initial.activityRows || 0
    countChanged(initial)
    await resize(false)
    // Hidden WebViews can throttle rAF. The timer only unblocks readiness,
    // it never causes a reveal without a live hover or explicit request.
    let sent = false
    async function ready() {
      if (sent) return
      sent = true
      clearTimeout(fallback)
      pendingReveal = null
      const intent = await native({ kind: 'presented' })
      presented = true
      if (intent?.preview || pendingReveal !== null)
        reveal(intent?.keyboard || pendingReveal)
    }
    const fallback = setTimeout(ready, 100)
    requestAnimationFrame(() => requestAnimationFrame(ready))
  })
  reduced.addEventListener('change', () => {
    if (reduced.matches && frame) {
      document.getAnimations().forEach((animation) => animation.cancel())
      resize(false)
    }
  })
})
