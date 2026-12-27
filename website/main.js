const en = document.documentElement.lang === 'en'
const links = window.WORKSPACE_LINKS || {}
for (const a of document.querySelectorAll('[data-target]')) {
  const ref = links[a.dataset.target]
  if (!ref) continue
  const url = new URL(en ? ref.replace(/^guide\//, 'guide/en-') : ref, location.href)
  if (url.protocol !== 'https:' && url.origin !== location.origin) continue
  if (!['https:', 'http:', 'file:'].includes(url.protocol)) continue
  a.href = url.href
  a.hidden = false
}
document.querySelector('#source-hint').hidden = !document.querySelector('[data-target=download]').hidden
function selector(group, select) {
  const buttons = [...document.querySelectorAll(group + ' button')]
  let current = 0
  const go = (index) => {
    current = (index + buttons.length) % buttons.length
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === current)))
    select(current, buttons[current])
  }
  buttons.forEach((button, i) => {
    button.addEventListener('click', () => go(i))
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      go(
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? -1
            : i + (['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1),
      )
      buttons[current].focus()
    })
  })
  go(0)
}
// Match the live endpoints after a resize, font change or layout switch.
const diagram = document.querySelector('.fabric')
const wires = diagram.querySelector('.wires')
const hub = diagram.querySelector('.hub-icon')
const peers = [...diagram.querySelectorAll('.peers .participant')]
const sources = [...diagram.querySelectorAll('.local .participant')]
const notes = [...document.querySelectorAll('.flow-notes p')]
function drawWires() {
  const compact = matchMedia('(max-width: 720px)').matches
  const area = diagram.getBoundingClientRect()
  const center = (compact ? hub.parentElement : hub).getBoundingClientRect()
  const point = (rect, end) =>
    compact
      ? [rect.left + rect.width / 2 - area.left, (end ? rect.bottom : rect.top) - area.top]
      : [(end ? rect.right : rect.left) - area.left, rect.top + rect.height / 2 - area.top]
  const links = document.createDocumentFragment()
  for (const [index, node] of [...sources, ...peers].entries()) {
    const incoming = index < sources.length
    const edge = node.getBoundingClientRect()
    const [x, y] = point(incoming ? edge : center, true)
    const [u, v] = point(incoming ? center : edge, false)
    const dx = (u - x) * 0.56,
      dy = (v - y) * 0.56
    const path = compact
      ? 'M' + x + ' ' + y + ' C' + x + ' ' + (y + dy) + ' ' + u + ' ' + (v - dy) + ' ' + u + ' ' + v
      : 'M' + x + ' ' + y + ' C' + (x + dx) + ' ' + y + ' ' + (u - dx) + ' ' + v + ' ' + u + ' ' + v
    for (const stroke of ['rail', 'pulse']) {
      const line = document.createElementNS('http://www.w3.org/2000/svg', 'path')
      line.setAttribute('d', path)
      line.setAttribute('pathLength', '100')
      line.setAttribute(
        'class',
        stroke + ' ' + (incoming ? 'into' : 'to-team') + ' lane-' + (index % sources.length),
      )
      links.appendChild(line)
    }
  }
  wires.replaceChildren(links)
}
const observer = new ResizeObserver(drawWires)
for (const item of [diagram, hub, ...sources, ...peers]) observer.observe(item)
drawWires()
selector('.destinations', (index) => {
  diagram.dataset.route = String(index)
  notes.forEach((p, i) => (p.hidden = i !== index))
  // Replay only on an explicit choice. No automatic tab changes.
  for (const animation of diagram.getAnimations({ subtree: true })) {
    if (['outbound', 'inbound', 'relayTurn'].includes(animation.animationName)) animation.currentTime = 0
  }
})
const preview = document.querySelector('.zoom img')
selector('.steps', (_, button) => {
  preview.src = 'assets/' + button.dataset.image + '.png'
  preview.alt = button.querySelector('b').textContent.slice(3)
})
const dialog = document.querySelector('dialog')
document.querySelector('.zoom').onclick = () => {
  const image = dialog.querySelector('img')
  image.src = preview.src
  image.alt = preview.alt
  dialog.showModal()
}
dialog.onclick = (event) => {
  if (event.target.tagName !== 'IMG') dialog.close()
}
const language = document.querySelector('a.language')
function keepSection() {
  language.hash = location.hash
}
window.addEventListener('hashchange', keepSection)
keepSection()
