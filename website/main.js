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
const download = document.querySelector('[data-target=download]')
if (!download.hidden) {
  const cta = document.querySelector('#get-app')
  cta.href = download.href
  cta.firstChild.nodeValue = en ? 'Download for Windows ' : '下载 Windows 版 '
}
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
const knowledge = diagram.querySelector('.knowledge')
const decision = diagram.querySelector('.decision')
function drawWires() {
  const area = diagram.getBoundingClientRect()
  const center = hub.getBoundingClientRect()
  const links = document.createDocumentFragment()
  function stroke(name, path) {
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    line.setAttribute('class', name)
    line.setAttribute('d', path)
    links.appendChild(line)
    return line
  }
  const middle = center.left + center.width / 2 - area.left
  const top = knowledge.getBoundingClientRect().bottom - area.top
  const bottom = decision.getBoundingClientRect().top - area.top
  stroke('branch', `M${middle} ${top} V${center.top - area.top}`)
  stroke('branch', `M${middle} ${center.bottom - area.top} V${bottom}`)
  for (const node of [...sources, ...peers]) {
    const incoming = sources.includes(node)
    const edge = node.getBoundingClientRect()
    const start = incoming ? edge : center
    const end = incoming ? center : edge
    const x = start.right - area.left
    const y = start.top + start.height / 2 - area.top
    const u = end.left - area.left
    const v = end.top + end.height / 2 - area.top
    const dx = (u - x) * 0.56
    const path = `M${x} ${y} C${x + dx} ${y} ${u - dx} ${v} ${u} ${v}`
    stroke('rail', path)
    stroke(incoming ? 'pulse into' : 'pulse to-team', path).setAttribute('pathLength', '100')
  }
  wires.replaceChildren(links)
}
const observer = new ResizeObserver(drawWires)
for (const item of [diagram, hub, knowledge, decision, ...sources, ...peers]) observer.observe(item)
drawWires()
const preview = document.querySelector('.zoom img')
selector('.steps', (_, button) => {
  preview.src = 'assets/' + button.dataset.image + '.png'
  preview.alt = button.querySelector('b').textContent + (en ? ' · Chinese interface' : ' · 示例项目')
  document.querySelector('#tour figcaption strong').textContent = button.querySelector('.step-title').textContent
  document.querySelector('#tour .step-description').textContent = button.querySelector('.step-summary').textContent
  const guide = document.querySelector('#tour figcaption a')
  // Offline links carry the current language and theme in the query string.
  const next = new URL('guide/' + (en ? 'en-' : '') + button.dataset.page + '.html', location.href)
  next.search = guide.search
  guide.href = next.href
  guide.textContent = button.dataset.label + ' →'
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
