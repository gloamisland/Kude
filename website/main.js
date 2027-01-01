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

const label = (zh, english) => (en ? english : zh)
const fabric = document.querySelector('.fabric')
const stack = fabric.querySelector('.stack')
const people = [...fabric.querySelectorAll('.person')]
const wires = fabric.querySelector('.wires')
const control = document.querySelector('.transport')
const motion = matchMedia('(prefers-reduced-motion: reduce)')
const rails = people.map(() => {
  const add = (tag) => wires.appendChild(document.createElementNS(wires.namespaceURI, tag))
  const path = add('path')
  path.classList.add('rail')
  path.setAttribute('pathLength', '1')
  const dot = add('circle')
  dot.setAttribute('r', 3.5)
  return { path, dot }
})

function connect() {
  const narrow = matchMedia('(max-width: 790px)').matches
  const x = fabric.clientWidth / 2,
    y = fabric.clientHeight / 2
  people.forEach((el, i) => {
    const side = i % 2 ? 1 : -1,
      row = i < 2 ? -1 : 1
    const startX = narrow
      ? el.offsetLeft + el.offsetWidth / 2
      : el.offsetLeft + (side < 0 ? el.offsetWidth : -7)
    const startY = narrow
      ? el.offsetTop + (row < 0 ? el.offsetHeight + 8 : -8)
      : el.offsetTop + el.offsetHeight / 2
    const endX = x + side * (narrow ? 64 : stack.offsetWidth / 2 - 8)
    const endY = y + row * (narrow ? stack.offsetHeight / 2 - 8 : 15)
    const midX = (startX + endX) / 2,
      midY = (startY + endY) / 2
    const handles = narrow ? [startX, midY, endX, midY] : [midX, startY, midX, endY]
    const { path, dot } = rails[i]
    path.setAttribute('d', 'M' + [startX, startY] + 'C' + [...handles, endX, endY])
    dot.setAttribute('cx', startX)
    dot.setAttribute('cy', startY)
  })
}
connect()
const observer = new ResizeObserver(connect)
for (const el of [fabric, ...people]) observer.observe(el)
let animations = []
let state = 'done'
function setState(next) {
  state = next
  control.classList.toggle('playing', next === 'playing')
  control.querySelector('span').textContent =
    next === 'done'
      ? label('重播演示', 'Replay')
      : next === 'paused'
        ? label('继续', 'Resume')
        : label('暂停', 'Pause')
  control.querySelector('use').setAttribute('href', next === 'paused' ? '#play' : '#replay')
}
for (const person of people) {
  const halo = document.createElementNS(wires.namespaceURI, 'circle')
  halo.setAttribute('class', 'halo')
  halo.setAttribute('cx', '24')
  halo.setAttribute('cy', '24')
  halo.setAttribute('r', '23')
  person.querySelector('svg').append(halo)
}
function playStory() {
  for (const anim of animations) anim.cancel()
  animations = []
  control.hidden = motion.matches
  if (motion.matches) return
  setState('playing')
  function tween(el, frames, delay, duration) {
    const a = el.animate(frames, { delay, duration, fill: 'both', easing: 'cubic-bezier(.22,.65,.28,1)' })
    animations.push(a)
    return a
  }
  const appear = [
    { opacity: 0, transform: 'translateY(7px)' },
    { opacity: 1, transform: 'none' },
  ]
  const times = [0, 2200, 4550, 7120, 9630]
  // Highlight the connection that carries the current contribution.
  for (const [scene, i] of [0, 0, 1, 3, 2].entries()) {
    const start = times[scene] + (scene === 0 ? 760 : 0)
    const duration = (times[scene + 1] || 11100) - start
    const focus = [{ opacity: 0 }, { opacity: 1, offset: 0.24 }, { opacity: 1, offset: 0.68 }, { opacity: 0 }]
    const pulse = tween(people[i].querySelector('.halo'), focus, start, duration)
    pulse.effect.updateTiming({ fill: 'none' })
    if (scene === 4) pulse.onfinish = () => setState('done')
    tween(
      rails[i].path,
      [{ opacity: 0.6 }, { opacity: 1, offset: 0.4 }, { opacity: 0.6 }],
      start,
      duration,
    ).effect.updateTiming({ fill: 'none' })
  }
  fabric.querySelectorAll('.moment').forEach((el, i) => {
    const frames = [...appear]
    const duration = i === 4 ? 480 : times[i + 1] - times[i]
    if (i !== 4) {
      frames[0] = { ...frames[0], offset: 0, easing: 'ease-out' }
      frames[1] = { ...frames[1], offset: 0.16 }
      frames.push({ ...appear[1], offset: 0.89 }, { opacity: 0, transform: 'translateY(-5px)' })
    }
    const a = tween(el, frames, times[i], duration)
    if (i !== 4) a.effect.updateTiming({ easing: 'linear' })
  })
  rails.forEach(({ path, dot }, i) => {
    const delay = [0, 2270, 2450, 2360][i]
    tween(people[i], appear, delay, 550)
    tween(
      path,
      [
        { strokeDasharray: '1', strokeDashoffset: i ? -1 : 1 },
        { strokeDasharray: '1', strokeDashoffset: 0 },
      ],
      delay + 135,
      820,
    )
    tween(dot, [{ opacity: 0 }, { opacity: 1 }], delay + (i ? 480 : 130), 360)
  })
}
control.onclick = () => {
  if (state === 'done') return playStory()
  const pause = state === 'playing'
  for (const a of animations) if (a.playState !== 'finished') pause ? a.pause() : a.play()
  setState(pause ? 'paused' : 'playing')
}
motion.addEventListener('change', playStory)
playStory()

const viewer = document.querySelector('.viewer')
const title = viewer.querySelector('strong')
const video = viewer.querySelector('video')
const photo = viewer.querySelector('img')
const caption = viewer.querySelector('p')
const credit = viewer.querySelector('small')
const steps = [
  [
    0,
    'Alex 在「电商平台项目」的资料库里查找团队已有的规则。',
    'Alex opens the E-commerce Platform project to find the team’s existing rules.',
  ],
  [
    6.17,
    'Alex 的「订单结算」会话查阅了 Sam 维护的《优惠计算规则》。',
    'Alex’s Checkout session reads the discount rules maintained by Sam.',
  ],
  [
    10.76,
    '文档里没有写明先后顺序。Alex 在「优惠叠加需求」空间里发起讨论。',
    'The document leaves a question open. Alex raises it in the Discount Stacking space.',
  ],
  [
    16.35,
    'Alex 的会话向同一空间里 Sam 的「营销活动」会话核实细节。',
    'Alex’s agent checks the details with Sam’s Promotions session in the same space.',
  ],
  [
    20.21,
    '答复回到提问的会话，Alex 可以在原对话里继续工作。',
    'The answer goes back to Alex’s original session.',
  ],
  [
    24.12,
    'Alex 在讨论中分享结论，Max 补充了需要考虑的另一种情况。',
    'Alex shares the answer with the group. Max points out another case to consider.',
  ],
  [
    30.76,
    'Sam 将确认过的结论写回原文，保存为新版本。',
    'Sam updates the shared document and saves a new revision.',
  ],
  [39.77, '对比历史版本，查看这次讨论补充了哪些内容。', 'Compare revisions to see what the team added.'],
  [
    47.69,
    'Jo 的「回归验证」会话已查阅新版文档，工作台里可以看到这次查阅记录。',
    'Jo’s Regression Testing session reads the new version. The activity appears in the workspace.',
  ],
]
video.ontimeupdate = () => {
  const step = steps.findLast((s) => s[0] <= video.currentTime) || steps[0]
  caption.textContent = step[en ? 2 : 1]
}
function openViewer(text, isVideo) {
  if (state === 'playing') control.click()
  title.textContent = text
  video.hidden = caption.hidden = credit.hidden = !isVideo
  photo.hidden = isVideo
  viewer.showModal()
}
document.querySelector('.demo').onclick = (event) => {
  if (!video.canPlayType('video/mp4') || event.ctrlKey || event.metaKey) return
  event.preventDefault()
  video.src = event.currentTarget.href
  video.ontimeupdate()
  openViewer(label('协作演示 · 从需求讨论到项目文档', 'Demo · From discussion to shared documentation'), true)
  video.play().catch(() => {}) // Native controls remain available if autoplay is blocked.
}
for (const button of document.querySelectorAll('.zoom'))
  button.onclick = () => {
    const img = button.querySelector('img')
    const clip = button.querySelector('video')
    const state = button.parentElement.dataset.state
    photo.src = img.src
    photo.alt = img.alt
    if (!clip || motion.matches || clip.error || state === 'error') {
      openViewer(img.alt, false)
      return
    }
    // A user can enlarge a clip before the inline player has decoded its first frame.
    video.poster = img.src
    video.onerror = () => {
      video.hidden = true
      photo.hidden = false
    }
    video.src = button.dataset.clip
    video.currentTime = clip.ended ? 0 : clip.currentTime
    openViewer(img.alt, true)
    caption.hidden = credit.hidden = true
    if (state !== 'paused') video.play().catch(() => {})
  }
viewer.querySelector('button').onclick = () => viewer.close()
viewer.onclick = (e) => {
  if (e.target === viewer) viewer.close()
}
viewer.onclose = () => {
  video.onerror = null
  video.removeAttribute('poster')
  if (video.hasAttribute('src')) {
    video.pause()
    video.removeAttribute('src')
    video.load()
  }
}
const language = document.querySelector('a.language')
function keepSection() {
  language.hash = location.hash
}
window.addEventListener('hashchange', keepSection)
keepSection()
