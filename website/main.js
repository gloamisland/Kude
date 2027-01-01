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
    'Alex 正在导入联系人，先看看同事留下的排查记录。',
    'Alex checks the team’s troubleshooting notes before importing contacts.',
  ],
  [
    5.8,
    'Alex 的会话查阅 Sam 整理的《导入失败怎么办》。',
    'Alex’s agent reads Sam’s guide to failed imports.',
  ],
  [
    10,
    '100 条里有 12 条超时。重试会不会把其他 88 条再导入一次？',
    '12 of 100 contacts timed out. Would a retry duplicate the other 88?',
  ],
  [15, 'Alex 的会话直接向 Sam 的会话核实重试规则。', 'Alex’s session asks Sam’s session how retries work.'],
  [
    18.9,
    '在原任务中点「重试失败项」，只会重试失败的 12 条。',
    'Retry the 12 failures from the original task. The other 88 are skipped.',
  ],
  [
    24.8,
    'Max 验证了结果，还提醒大家不用重新上传整个文件。',
    'Max confirms the result. No need to upload the entire file again.',
  ],
  [31.3, 'Sam 把这次验证过的步骤补进原文。', 'Sam adds the verified steps to the original guide.'],
  [40.5, '对比历史版本，看看这次补了哪些细节。', 'Compare revisions to see what changed.'],
  [
    45.5,
    'Jo 的会话已查阅新版本，下一次可以直接复用。',
    'Jo’s session has read the new revision and can reuse the steps.',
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
  openViewer(label('从讨论到更新项目资料', 'From discussion to an updated project document'), true)
  video.play().catch(() => {}) // Native controls remain available if autoplay is blocked.
}
for (const button of document.querySelectorAll('.zoom'))
  button.onclick = () => {
    const img = button.querySelector('img')
    const clip = button.querySelector('video')
    if (clip?.readyState >= 2 && button.parentElement.classList.contains('ready')) {
      video.src = clip.currentSrc
      video.currentTime = clip.ended ? 0 : clip.currentTime
      openViewer(img.alt, true)
      caption.hidden = credit.hidden = true
      if (!clip.paused || clip.ended) video.play().catch(() => {})
      return
    }
    photo.src = img.src
    photo.alt = img.alt
    openViewer(img.alt, false)
  }
viewer.querySelector('button').onclick = () => viewer.close()
viewer.onclick = (e) => {
  if (e.target === viewer) viewer.close()
}
viewer.onclose = () => {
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
