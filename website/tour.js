// The screenshots remain usable offline, without autoplay or without an MP4 decoder.
;(() => {
  if (!window.IntersectionObserver || !document.createElement('video').canPlayType('video/mp4')) return
  const reduce = matchMedia('(prefers-reduced-motion: reduce)')
  const viewer = document.querySelector('.viewer')
  const en = document.documentElement.lang === 'en'
  function setup(zoom) {
    const frame = document.createElement('div')
    frame.className = 'scene'
    zoom.before(frame)
    frame.append(zoom)
    const clip = document.createElement('video')
    clip.preload = 'none'
    clip.playsInline = true
    clip.muted = true
    clip.setAttribute('aria-hidden', 'true')
    clip.disablePictureInPicture = true
    zoom.append(clip)
    const action = document.createElement('button')
    action.type = 'button'
    action.className = 'scene-control'
    frame.append(action)
    const topic = frame.closest('article').querySelector('.kicker').textContent
    let mode
    let visible = false
    function update(next) {
      mode = next
      frame.dataset.state = mode
      action.hidden = mode === 'error' || reduce.matches
      const playing = mode === 'playing'
      const replay = mode === 'done'
      const icon = playing ? 'pause' : replay ? 'replay' : 'play'
      const name = en
        ? { pause: 'Pause', replay: 'Replay', play: 'Play' }
        : { pause: '暂停', replay: '重播', play: '播放' }
      action.innerHTML = '<svg aria-hidden="true"><use href="#' + icon + '"/></svg>'
      action.title = name[icon] + ' · ' + topic
      action.setAttribute('aria-label', action.title)
    }
    function pause(next) {
      clip.pause()
      update(next)
    }
    function play() {
      if (!clip.hasAttribute('src')) clip.src = zoom.dataset.clip
      if (clip.ended) clip.currentTime = 0
      update('playing')
      clip.play().catch((err) => {
        if (mode === 'playing' && err.name !== 'AbortError')
          update(err.name === 'NotAllowedError' ? 'paused' : 'error')
      })
    }
    function sync() {
      if (mode === 'error') return
      if (reduce.matches) {
        pause('idle')
        frame.classList.remove('ready')
        if (clip.hasAttribute('src')) {
          clip.removeAttribute('src')
          clip.load()
        }
        return
      }
      action.hidden = false
      const active = visible && !document.hidden && !viewer.open
      if (active && (mode === 'idle' || mode === 'away')) play()
      if (!active && mode === 'playing') pause('away')
    }
    action.onclick = () => (mode === 'playing' ? pause('paused') : play())
    clip.onplaying = () => {
      if (!reduce.matches) frame.classList.add('ready')
    }
    clip.onended = () => update('done')
    clip.onerror = () => {
      frame.classList.remove('ready')
      update('error')
    }
    update('idle')
    const observer = new IntersectionObserver(
      (entries) => {
        visible = entries.at(-1).intersectionRatio >= 0.48
        sync()
      },
      { threshold: [0, 0.48] },
    )
    observer.observe(frame)
    return sync
  }
  const players = [...document.querySelectorAll('#tour [data-clip]')].map(setup)
  const sync = () => players.forEach((refresh) => refresh())
  document.addEventListener('visibilitychange', sync)
  reduce.addEventListener('change', sync)
  new MutationObserver(sync).observe(viewer, { attributes: true, attributeFilter: ['open'] })
})()
