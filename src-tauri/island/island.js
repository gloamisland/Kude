import { activitySymbol } from './status.js'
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
    pending = null
    if (!previewOn) {
      for (const node of renderers.values()) {
        node.querySelector('.detail').textContent = node.dataset.status || ''
        node.removeAttribute('title')
        delete node.dataset.signature
      }
      fitActivity()
    }
    refreshActivity()
  }
  const fold = document.querySelector('.fold')
  const inbox = panel.querySelector('footer button:last-child')
  const projectName = panel.querySelector('.project-name')
  let hasProject = true
  function setScope(name) {
    const label = name || (hasProject ? '当前项目' : 'Kude')
    projectName.textContent = label
    projectName.title = label
  }
  function syncScope(detail) {
    if (typeof detail?.hasProject !== 'boolean') return
    hasProject = detail.hasProject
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
  const native = (event) => window.__TAURI_INTERNALS__.invoke('island_event', { event })
  const amount = (n) => (n >= 1000 ? '999+' : String(n))
  const available = () => rows.filter((row) => !row.hidden)
  let expanded = false,
    pinned = false,
    hovered = false,
    reversing = false,
    manualFold = false,
    presented = false,
    pendingReveal = null,
    keyboard = false,
    timer,
    revision = 0,
    previous = null,
    frame,
    motion,
    compactLeft = 20,
    expandedWidth = 354,
    expandedHeight = 320

  const get = (name) => panel.querySelector(name)
  const heading = get('h1'),
    list = get('section'),
    footer = get('footer')
  const nav = get('.reviewNav'),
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
  let reviewing = false,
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
  window.addEventListener('island-position', (e) => {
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
    hint = get('.placeholder')
  function animateSymbol(node, index) {
    const entering = index !== undefined
    if (reduced.matches || !expanded || reviewing || (!entering && motion)) return
    // Keep the stroke on the same timeline as the panel. Only stagger the
    // first visible rows; no offscreen or continuous spinners.
    if (entering && index >= 4) return
    const delay =
      entering && motion
        ? Math.max(0, motion.duration * 0.42 - (motion.lead.currentTime || 0)) + 45 * index
        : 0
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
        delay,
      )
    } else if (name === 'decision' || name === 'question') {
      effect(
        svg,
        { transform: [entering ? 'scale(.82)' : 'scale(1)', 'scale(1.12)', 'scale(1)'], offset: [0, 0.4, 1] },
        390,
        delay,
      )
    } else if (name === 'queued') {
      effect(svg, { transform: ['rotate(0)', 'rotate(180deg)'] }, 470, delay)
    } else if (name === 'attachment') {
      effect(svg, { transform: ['rotate(0)', 'rotate(-14deg)', 'rotate(4deg)', 'rotate(0)'] }, 470, delay)
    } else if (entering && name !== 'reply') {
      effect(stroke, { strokeDashoffset: ['1', '0'] }, 350, delay)
    } else {
      effect(svg, { transform: ['translateY(0)', 'translateY(-2px)', 'translateY(0)'] }, 330, delay)
    }
  }
  const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const day = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
  const renderers = new Map()
  // The window animation owns the outer SVG. Rotate only its inner strokes.
  const rotor = mark.querySelector('g')
  let turn
  function turnMark(loading) {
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
  let activityHint = 0,
    requestedRows = 0,
    requestedAnswers = 0,
    projectId,
    loadId = 0,
    pending,
    refreshTimer
  const showing = () => activityHint > 0 || !!projectId
  // Count the entire category strip as one line. No record content is needed
  // for the initial layout, and a folded panel retains only this bounded hint.
  const lines = () =>
    showing() && !reviewing
      ? Math.min(
          4,
          (renderers.size || activityHint) +
            Number(available().length > 0 && !list.classList.contains('inline')),
        )
      : 0
  const answerLines = () => previewOn && !reviewing ? Math.min(4, flow.querySelectorAll('.answer').length) : 0
  function fitActivity() {
    if (expanded && !motion && !reviewing && (requestedRows !== lines() || requestedAnswers !== answerLines())) resize()
  }
  const shortLabels = ['决策', '审阅', '回复', '知识']
  rows.forEach((row, i) => {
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
    root.classList.toggle('activity-mode', active)
    flow.hidden = !active
    history.hidden = !projectId
    primaryAction()
    if (!reviewing) heading.textContent = active ? '协作动态' : '协作待办'
    if (active) fitCategories()
  }
  // Use full action names while they fit. Re-evaluate only on content or
  // viewport changes, never on the panel's animation frames.
  function fitCategories() {
    if (reviewing) return
    list.classList.remove('inline')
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
  function forget() {
    setPreview(false)
    turn?.cancel()
    ++loadId
    clearTimeout(refreshTimer)
    projectId = pending = null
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
  function drawActivity(items) {
    const now = new Date().toDateString()
    const keys = new Set(items.map((x) => x.questionKey || x.key))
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
        renderers.set(rowKey, node)
        node.addEventListener('pointerenter', () => animateSymbol(node))
      }
      // Template clones don't share the live document's animation timeline
      // until adoption. Attach before scheduling any entry effects.
      if (cursor.nextElementSibling !== node) cursor.after(node)
      cursor = node
      node.onclick = () =>
        item.kind === 'decision' && item.needsMe ? loadCard(0, item.messageId) : visit(item)
      const tone = item.needsMe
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
      const peer = item.file || decision ? '' : item.peerName || item.spaceName
      const action = item.file
        ? item.kind === 'attachment'
          ? '查阅附件'
          : '查阅资料'
        : decision
          ? item.needsMe
            ? '等你决定'
            : item.status === 'approved'
              ? '已通过'
              : item.status === 'rejected'
                ? '已驳回'
                : item.status === 'cancelled'
                  ? '已取消'
                  : '发起决策'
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
      const line = question || item.file ||
        (decision && item.needsMe ? (item.spaceName ? item.spaceName + ' · 查看请求' : '查看决策请求') : status)
      const at = new Date(item.at)
      const stamp = at.toDateString() === now ? clock.format(at) : day.format(at)
      const sig = JSON.stringify([
        glyph.name,
        tone,
        item.actorName,
        peer,
        action,
        line,
        answer,
        status,
        stamp,
        item.spaceName,
      ])
      if (node.dataset.signature !== sig) {
        node.dataset.signature = sig
        node.dataset.tone = tone
        const svg = node.querySelector('.eventGlyph')
        const changed = svg.dataset.symbol !== glyph.name
        svg.dataset.symbol = glyph.name
        svg.querySelector('.shape').setAttribute('d', glyph.base)
        svg.querySelector('.trace').setAttribute('d', glyph.mark)
        if (changed) animateSymbol(node, index)
        node.querySelector('.route bdi').textContent = item.actorName
        node.querySelector('i').textContent = action
        node.querySelector('.route bdi:last-child').textContent = peer || ''
        const detail = node.querySelector('.detail')
        node.dataset.status = item.file || status || ''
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
          item.spaceName,
          item.actorName + ' ' + action + ' ' + (peer || ''),
          line,
          answer,
          question && status,
          at.toLocaleString('zh-CN'),
        ]
          .filter(Boolean)
          .join(' · ')
        if (changed && !reviewing && index < 4) {
          if (motion && expanded) {
            const delay = Math.max(0, motion.duration * 0.38 - (motion.lead.currentTime || 0)) + 28 * index
            effect(node, { opacity: [0, 1], transform: ['translateY(5px)', 'translateY(0)'] }, 190, delay)
          } else if (!motion) effect(node.querySelector('.copy'), { opacity: [0.74, 1] }, 205)
        }
      }
    }
    const canPreview = items.some((item) => item.kind === 'ask' || item.questionKey)
    preview.disabled = !canPreview && !previewOn
    preview.title = preview.disabled ? '暂无可预览的问答' : previewOn ? '隐藏问答预览' : '显示问答预览（仅本次展开）'
    if (keyboard && focused && !focused.isConnected) (flow.querySelector('button') || inbox).focus()
    else if (keyboard && focused && flow.contains(focused) && document.activeElement !== focused)
      focused.focus()
  }
  function applyActivity(data) {
    if (!expanded) return
    if (projectId && projectId === data?.projectId && data.items.some((item) => !renderers.has(item.key)))
      turnMark(false)
    setScope(data?.projectName)
    projectId = data?.items?.length ? data.projectId : null
    activityHint = Math.min(4, data?.items?.length || 0)
    hint.hidden = true
    drawActivity(data?.items || [])
    mode()
    fitActivity()
  }
  async function refreshActivity() {
    if (!expanded) return
    const token = ++loadId
    if (!projectId && activityHint) turnMark(true)
    try {
      const data = await window.__TAURI_INTERNALS__.invoke('island_activity', { preview: previewOn })
      if (token !== loadId || !expanded) return
      if (!Array.isArray(data?.items)) return applyActivity(null)
      if (motion && !!data.items.length !== showing()) pending = data
      else applyActivity(data)
    } catch {
      if (token === loadId && expanded) applyActivity(null)
    } finally {
      if (token === loadId) settleMark()
    }
  }
  window.addEventListener('island-refresh', ({ detail }) => {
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
    if (visible) turn?.cancel()
    reviewing = visible
    root.classList.toggle('reviewing', visible)
    list.hidden = footer.hidden = visible
    sheet.hidden = back.hidden = choice.hidden = nav.hidden = !visible
    if (!visible) mark.style.opacity = '1'
    if (visible) heading.textContent = '项目决策'
    else mode()
  }
  function wipe() {
    clearTimeout(lifetime)
    sequence++
    card = chosen = null
    saving = false
    for (const el of [source, sender, body, context, result, stamp]) el.textContent = ''
    result.hidden = true
    get('.reviewNav span').textContent = ''
    article.scrollTop = 0
    rail.hidden = true
    sheet.classList.remove('above', 'below')
    read.hidden = yes.hidden = no.hidden = cancel.hidden = true
    prev.hidden = next.hidden = true
    full.hidden = false
    prev.disabled = next.disabled = true
    back.disabled = false
  }
  function stopReview(resizePanel = true) {
    if (!reviewing) return
    wipe()
    reviewVisible(false)
    if (resizePanel && expanded) {
      resize()
      if (keyboard) (available()[0] || inbox).focus()
    }
  }
  function outcome(message) {
    wipe()
    heading.textContent = '项目决策'
    result.hidden = false
    result.textContent = message
    if (keyboard) back.focus()
    lifetime = setTimeout(() => stopReview(), 5000)
  }
  function controls() {
    const confirming = chosen !== null
    if (card?.ticket) heading.textContent = confirming ? (chosen ? '确认通过请求？' : '确认驳回请求？') : '项目决策'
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
  async function loadCard(index, messageId) {
    wipe()
    reviewVisible(true)
    result.hidden = false
    result.textContent = '正在加载决策…'
    const progress = mark.cloneNode(true)
    progress.removeAttribute('style')
    progress.setAttribute('class', 'brand-motion')
    result.prepend(progress)
    const token = sequence
    lifetime = setTimeout(() => stopReview(), 90000)
    try {
      const [data] = await Promise.all([
        window.__TAURI_INTERNALS__.invoke('island_review', {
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
      source.textContent = card.project + '  /  ' + card.space
      const tool = card.host === 'Human' ? '项目成员' : card.host === 'Other' ? '' : card.host
      sender.textContent = [card.sender, tool && !card.sender.includes(tool) && tool].filter(Boolean).join(' · ')
      stamp.textContent = new Date(card.createdAt).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
      body.textContent = card.body
      context.textContent = '决定会发回提问者。后续操作仍需单独授权。'
      article.scrollTop = 0
      controls()
      if (!motion) effect(sheet, { opacity: [0.55, 1], transform: ['translateY(4px)', 'translateY(0)'] }, 180)
      if (keyboard) article.focus({ preventScroll: true })
    } catch {
      if (sequence === token) outcome('无法打开这项请求，请在收件箱查看最新状态。')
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
    try {
      const reply = await window.__TAURI_INTERNALS__.invoke('island_review', {
        index: card.index,
        ticket: card.ticket,
        approved,
      })
      if (token !== sequence) return
      if (!reply?.recorded) return outcome('尚未收到确认，请到收件箱核对处理记录。')
      outcome(approved ? '已通过，已记录你的决定。' : '已驳回，已记录你的决定。')
    } catch {
      if (token === sequence) outcome('未能确认结果。请在收件箱核对处理记录。')
    }
  }
  back.onclick = () => stopReview()
  full.onclick = () => {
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
  window.addEventListener('island-clear', () => {
    activityHint = 0
    forget()
    stopReview()
    if (expanded) resize().then(refreshActivity)
  })

  async function resize(animate = true) {
    const token = ++revision
    const current = sample()
    requestedRows = lines()
    requestedAnswers = answerLines()
    const model = await native({
      kind: 'layout',
      rows: requestedRows,
      answers: requestedAnswers,
      review: reviewing,
      start: current ? Object.fromEntries(Object.entries(current).map(([k, v]) => [k, Math.round(v)])) : null,
      expanded,
      animate: animate && !reduced.matches,
      ratio: window.devicePixelRatio,
    })
    if (token !== revision || !model) return
    position(model)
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
  async function expand(next, automatic = false) {
    clearTimeout(timer)
    if (expanded === next) return
    manualFold = !next && !automatic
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
      release(true)
    }
    if (next) {
      mode()
      hint.hidden = !showing() || !!projectId
    } else {
      ++loadId
      settleMark()
      pending = null
      clearTimeout(refreshTimer)
    }
    await resize()
    if (next && expanded) refreshActivity()
  }
  function autoFold(delay = reviewing ? 750 : 315) {
    clearTimeout(timer)
    if (expanded && !drag && !seek && !hovered && !pinned && !keyboard)
      timer = setTimeout(() => expand(false, true), delay)
  }
  async function reveal(focus) {
    await expand(true)
    if (focus && expanded) {
      keyboard = await native({ kind: 'focus' })
      if (keyboard && expanded) (reviewing ? article : available()[0] || inbox).focus({ preventScroll: true })
      else if (keyboard) release(true)
    }
    autoFold(5000)
  }
  root.addEventListener('mouseenter', () => {
    hovered = true
    clearTimeout(timer)
    if (!expanded && !drag && !manualFold) {
      // If the pointer slips off the panel during an automatic fold,
      // reverse from the current geometry without a second hover delay.
      if (root.classList.contains('moving')) {
        if (reversing) expand(true)
      } else timer = setTimeout(() => expand(true), 155)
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
  function primaryAction() {
    const connect = hasProject && previous?.label === '未接入' && !previous.count && !showing()
    inbox.dataset.action = connect ? 'connect' : 'open'
    inbox.firstChild.nodeValue = !hasProject ? '打开 Kude' : connect ? '接入会话' : '打开收件箱'
  }
  inbox.onclick = async () => {
    if (inbox.dataset.action !== 'connect') return open()
    if (!expanded || reviewing || !hasProject) return
    await native({ kind: 'connect' })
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
    if (event.key === 'Escape') {
      event.preventDefault()
      expand(false)
      return
    }
    if (event.repeat && ['Enter', ' '].includes(event.key)) {
      event.preventDefault()
      return
    }
    const items = [...panel.querySelectorAll('button,article')].filter(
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
      transform: ['translateY(' + (change > 0 ? 5 : -5) + 'px)', 'translateY(0)'],
    })
  }
  function countChanged(summaryData) {
    const { count, values, compactWidth, compactLabel, compactTone } = summaryData
    syncScope(summaryData)
    const first = previous === null
    const change = count - (previous?.count || 0)
    const positions = rows.map((row) => (row.hidden ? null : row.offsetTop))
    const oldFocus = document.activeElement
    const label = compactLabel || (count ? '待处理 ' + amount(count) : '协作')
    const tone = compactTone || (count ? 'attention' : 'quiet')
    if (
      first ||
      change ||
      previous.label !== label ||
      signal.dataset.tone !== tone ||
      previous.compactWidth !== compactWidth
    ) {
      root.classList.toggle('pending', count > 0)
      status.textContent = count ? label.replace(/\s+\d+\+?$/, '') : label
      counter.textContent = count ? amount(count) : ''
      counter.hidden = !count
      signal.toggleAttribute('hidden', !!count)
      signal.dataset.tone = tone
      // Native and WebView use one measured width. In a stand-alone preview
      // the intrinsic size provides the same padding without native metrics.
      collapsed.style.width = 'max-content'
      folded.width = Math.min(view.canvas.width, compactWidth || Math.ceil(collapsed.offsetWidth / 2) * 2)
      collapsed.style.width = folded.width + 'px'
      collapsed.setAttribute('aria-label', '展开协作待办，' + label)
      badge.hidden = !count
      badge.textContent = count ? amount(count) : ''
      if (!first) {
        if (!expanded) {
          roll(status, change)
          if (change > 0) effect(counter, { transform: ['scale(.88)', 'scale(1.06)', 'scale(1)'] }, 260)
        } else if (count && change) roll(badge, change)
      }
      compactLeft = placeholder.offsetLeft - 2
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
        !hasProject && label === '协作' ? '打开项目，查看协作动态' :
        tone === 'online' && !label.startsWith('新答复') ? label + ' · 暂无待办' : inactive[label] || label
    }
    reader.textContent = summary.join('，') || label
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
      if (keyboard && rows.includes(oldFocus) && oldFocus.hidden) (available()[0] || inbox).focus()
    }
    previous = { count, values, label, compactWidth }
    primaryAction()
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
    const { x, y } = bounds(size),
      { width, height } = view.canvas
    const r = size.radius,
      top = view.floating ? r : 0
    return (
      'inset(' +
      [y, Math.max(0, width - size.width - x), Math.max(0, height - size.height - y), x]
        .map((v) => v.toFixed(3) + 'px')
        .join(' ') +
      ' round ' +
      [top, top, r, r].map((v) => v.toFixed(3) + 'px').join(' ') +
      ')'
    )
  }
  const translate = (x, y) => 'translate(' + x.toFixed(3) + 'px,' + y.toFixed(3) + 'px)'
  function layers() {
    const from = bounds(folded)
    const entries = reviewing ? [sheet, choice] : [list, flow]
    const layers = [
      [root, (f) => ({ clipPath: outline(f) })],
      [
        collapsed,
        (_, p) => ({
          opacity: 1 - smooth(p / 0.41),
          transform: translate(from.x, from.y - 3 * smooth(p / 0.41)),
        }),
      ],
      [
        mark,
        (f, p) => {
          const { x, y } = bounds(f)
          return {
            opacity: reviewing ? 1 - smooth(p / 0.41) : 1,
            transform:
              translate(x + compactLeft + (20 - compactLeft) * p, y + 5 + 9 * p) +
              ' scale(' +
              (0.8 + 0.2 * p) +
              ')',
          }
        },
      ],
      [
        panel,
        (f, p) => ({
          opacity: smooth((p - 0.21) / 0.46),
          transform: translate(bounds({ width: expandedWidth, height: f.height }).x, bounds(f).y),
        }),
      ],
    ]
    for (const [i, el] of [get('header'), ...(entries.length ? entries : [empty]), footer].entries()) {
      const delay = 0.18 + 0.08 * i
      layers.push([
        el,
        (f, p) => {
          const t = smooth((p - delay) / 0.43)
          const shift = el === footer && p === 1 ? f.height - expandedHeight : 0
          return { opacity: t, translate: '0 ' + (shift + (1 - t) * (i ? 8 : 4)).toFixed(2) + 'px' }
        },
      ])
    }
    return layers
  }
  function progress(f) {
    if (f.height <= folded.height) return 0
    return clamp((f.width - folded.width) / Math.max(1, expandedWidth - folded.width))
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
      paint()
      if (done) for (const a of done.animations) a.cancel()
      root.classList.remove('moving')
      if (reviewing && card) controls()
      native({ kind: 'frame', generation, frame, done: true })
      if (!opening) {
        stopReview(false)
        forget()
        flow.scrollTop = 0
      } else if (pending) {
        const next = pending
        pending = null
        applyActivity(next)
      } else fitActivity()
    }
    if (instant) {
      finish()
      return
    }
    const duration =
      start.height === folded.height && !opening
        ? 190
        : (sameWidth ? 240 : opening ? 410 : 315) * (0.48 + 0.52 * Math.sqrt(clamp(distance)))
    const ease = (t) => 1 - Math.pow(1 - smooth(t), 1.55)
    const mix = (k, t) => start[k] + (target[k] - start[k]) * t
    function at(t) {
      const x = opening ? ease(t * 1.09) : smooth(t)
      const y = sameWidth ? ease(t) : opening ? ease((t - 0.04) / 0.96) : smooth(t * 1.08)
      return { width: mix('width', x), height: mix('height', y), radius: mix('radius', x) }
    }
    const samples = Array.from({ length: 33 }, (_, i) => at(i / 32))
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
    motion = { lead, animations, duration, at }
    lead.finished.then(
      () => {
        if (motion?.lead === lead) finish()
      },
      () => {},
    )
  }
  window.addEventListener('island-count', ({ detail }) => {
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
  window.addEventListener('island-reveal', ({ detail }) => {
    if (!presented) pendingReveal = !!pendingReveal || !!detail?.keyboard
    else reveal(detail?.keyboard)
  })
  window.addEventListener('island-reflow', () => resize(false))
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
      if (intent?.preview || pendingReveal !== null) reveal(intent?.keyboard || pendingReveal)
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
