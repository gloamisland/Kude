const en = document.documentElement.lang === 'en'
const input = document.querySelector('input[type="search"]')
const matches = document.getElementById('matches')
function toggle(open) {
  matches.hidden = !open
  input.setAttribute('aria-expanded', String(open))
}
function search() {
  const query = input.value.trim().toLowerCase()
  matches.replaceChildren()
  if (!query) return toggle(false)
  const terms = [...new Set(query.split(/\s+/))]
  const found = []
  for (const item of window.WORKSPACE_DOCS) {
    const body = item.text.toLowerCase()
    const heading = item.sub.toLowerCase()
    const places = terms.map((term) => body.indexOf(term))
    if (!terms.every((term, i) => places[i] >= 0 || heading.includes(term))) continue
    const score =
      (heading.includes(query) ? 12 : 0) +
      (body.includes(query) ? 3 : 0) +
      terms.filter((term) => heading.includes(term)).length * 4 -
      (item.url.startsWith('changes.') || item.url.startsWith('upgrade.') ? 2 : 0)
    const place = Math.min(...places.filter((n) => n >= 0))
    found.push({ ...item, place: Number.isFinite(place) ? place : 0, score })
  }
  found.sort((a, b) => b.score - a.score)
  const highlight = (node, value) => {
    const lower = value.toLowerCase()
    let index = 0
    while (index < value.length) {
      const next = Math.min(...terms.map((term) => lower.indexOf(term, index)).filter((i) => i >= 0))
      node.append(value.slice(index, next))
      if (!Number.isFinite(next)) break
      const matched = terms.find((term) => lower.startsWith(term, next))
      const mark = document.createElement('mark')
      mark.textContent = value.slice(next, next + matched.length)
      node.append(mark)
      index = next + matched.length
    }
  }
  for (const hit of found.slice(0, 16)) {
    const a = document.createElement('a')
    a.href = hit.url
    if (location.protocol === 'file:')
      a.search = '?theme=' + document.documentElement.dataset.theme + '&lang=' + document.documentElement.lang
    const title = document.createElement('strong')
    highlight(title, hit.title + ' · ' + hit.sub)
    const snippet = document.createElement('span')
    const index = Math.max(0, hit.place - 22)
    highlight(snippet, (index ? '…' : '') + hit.text.slice(index, index + 90))
    a.append(title, snippet)
    a.addEventListener('click', () => toggle(false))
    matches.append(a)
  }
  if (!found.length)
    matches.textContent = en
      ? 'No results. Try “offline” or “review”.'
      : '未找到相关章节，试试「离线」或「审核」'
  toggle(true)
  matches.scrollTop = 0
}
input.addEventListener('input', search)
input.addEventListener('focus', (e) => {
  if (!matches.contains(e.relatedTarget)) search()
})
input.addEventListener('click', search)
document.addEventListener('focusin', (e) => {
  if (!e.target.closest('.search')) toggle(false)
})
document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('.search')) toggle(false)
})
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return
  if (e.key === '/' && e.target !== input) {
    e.preventDefault()
    input.focus()
    input.select()
  } else if (e.key === 'Escape') {
    toggle(false)
    if (e.target.closest('.search')) {
      e.preventDefault()
      input.focus({ preventScroll: true })
      toggle(false)
      input.select()
    }
  } else if (!matches.hidden) {
    const results = [...matches.querySelectorAll('a')]
    const n = results.indexOf(document.activeElement)
    if (e.key === 'Enter' && n < 0) results[0]?.click()
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = n + (e.key === 'ArrowDown' ? 1 : -1)
      ;(results[next] || input).focus()
    }
  }
})
for (const el of document.querySelectorAll('table')) {
  const wrapper = document.createElement('div')
  wrapper.className = 'table'
  el.before(wrapper)
  wrapper.append(el)
}
const toc = [...document.querySelectorAll('aside a')]
if (toc.length) {
  const headings = toc.map((a) => document.getElementById(a.hash.slice(1)))
  let current
  const update = () => {
    const next = toc[headings.findLastIndex((h) => h.getBoundingClientRect().top <= 115)]
    if (current === next) return
    current?.removeAttribute('aria-current')
    current = next
    current?.setAttribute('aria-current', 'location')
  }
  update()
  document.addEventListener('scroll', update, { passive: true })
}
// Enhance the same Markdown that readers see in the source package.
const intro = document.querySelector('main[data-guide="index"]')
for (const list of intro?.querySelectorAll('h2 + ul') || []) {
  if ([...list.children].some((item) => item.querySelectorAll('a').length !== 1)) continue
  for (const item of list.children) {
    const link = item.querySelector('a')
    const label = document.createElement('strong')
    label.textContent = link.textContent
    const caption = document.createElement('span')
    link.remove()
    caption.textContent = item.textContent.trim()
    link.replaceChildren(label, caption)
    item.replaceChildren(link)
  }
  list.className = 'directory'
}
const routes = [...document.querySelectorAll('main[data-guide="how-it-works"] p')].filter(
  (p) => p.firstElementChild?.tagName === 'STRONG' && p.textContent.includes(' → '),
)
if (routes.length === 2) {
  const frame = document.createElement('div')
  frame.className = 'routing'
  const choices = document.createElement('div')
  choices.setAttribute('role', 'group')
  choices.setAttribute('aria-label', en ? 'Choose a delivery path' : '选择协作方式')
  const path = document.createElement('div')
  path.className = 'path'
  path.setAttribute('aria-live', 'polite')
  const detail = document.createElement('p')
  routes[0].before(frame)
  frame.append(choices, path, detail)
  const select = (i, steps) => {
    ;[...choices.children].forEach((b, index) => b.setAttribute('aria-pressed', String(i === index)))
    path.replaceChildren()
    for (const step of steps) {
      const node = document.createElement('span')
      node.textContent = step
      path.append(node)
    }
    detail.textContent = en
      ? i === 0
        ? 'The local gateway delivers messages between the two sessions.'
        : 'Both gateways connect to the relay. The sender keeps undelivered messages locally.'
      : i === 0
        ? '两条会话共用一个本地网关，协作消息在本机投递。'
        : '两边的网关各自连接中继。中继负责转发，离线消息由发送方保管。'
  }
  routes.forEach((p, i) => {
    const button = document.createElement('button')
    const title = p.querySelector('strong')
    button.type = 'button'
    button.textContent = title.textContent
    title.remove()
    const steps = p.textContent.trim().split(' → ')
    button.addEventListener('click', () => select(i, steps))
    choices.append(button)
    p.remove()
  })
  choices.lastElementChild.click()
}

const menu = document.querySelector('nav .menu')
const chapters = document.getElementById('chapters')
const mobile = matchMedia('(max-width: 830px)')
function showChapters(open) {
  menu.hidden = !mobile.matches
  menu.setAttribute('aria-expanded', String(open))
  chapters.hidden = mobile.matches && !open
}
menu.addEventListener('click', () => showChapters(chapters.hidden))
document.querySelector('nav').addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && mobile.matches && !chapters.hidden) {
    showChapters(false)
    menu.focus()
  }
})
mobile.addEventListener('change', () => showChapters(false))
showChapters(false)
if (!mobile.matches) {
  const nav = document.querySelector('nav')
  const selected = nav.querySelector('[aria-current]')
  if (selected && selected.offsetTop + selected.offsetHeight > nav.clientHeight) {
    nav.scrollTop = selected.offsetTop - nav.clientHeight / 2
  }
}
