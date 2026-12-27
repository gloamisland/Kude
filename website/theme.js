// Run before first paint. Some browsers isolate storage for each file in offline help.
;(() => {
  const root = document.documentElement
  const en = root.lang === 'en'
  const key = 'workspace.site.theme'
  const local = location.protocol === 'file:'
  const requested = local && new URLSearchParams(location.search).get('theme')
  const languageKey = 'kude.site.language'
  const current = root.lang
  const alternate = en ? 'zh-CN' : 'en'
  const params = new URLSearchParams(location.search)
  const section = location.pathname.split('/').pop() || 'index.html'
  const isGuide = /\/guide\/[^/]+\.html$/.test(location.pathname)
  const counterpart = new URL(
    isGuide ? (en ? section.slice(3) : 'en-' + section) : en ? 'index.html' : 'en.html',
    location.href,
  )
  const stored = (name) => {
    try {
      return localStorage.getItem(name)
    } catch {
      return null
    }
  }
  const remember = (name, value) => {
    try {
      localStorage.setItem(name, value)
    } catch {}
  }
  function switchTo(language) {
    if (language !== alternate) return
    const url = new URL(counterpart)
    url.search = location.search
    url.searchParams.set('lang', language)
    if (!isGuide) url.hash = location.hash
    location.replace(url.href)
  }
  const choice = params.get('lang')
  if (choice === current) remember(languageKey, current)
  else if (choice === alternate) switchTo(alternate)
  else switchTo(stored(languageKey))
  // Consume switch parameters once so a reload or browser history cannot undo a later choice.
  if (choice || params.has('theme')) {
    const clean = new URL(location.href)
    clean.searchParams.delete('lang')
    clean.searchParams.delete('theme')
    try {
      history.replaceState(history.state, '', clean)
    } catch {}
  }
  window.addEventListener('storage', (event) => {
    if (event.key === languageKey) switchTo(event.newValue)
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) switchTo(stored(languageKey))
  })
  const preference = () => stored(key)
  let button
  function apply(mode, save) {
    const light = mode === 'light'
    root.dataset.theme = light ? 'light' : 'dark'
    if (save) {
      try {
        localStorage.setItem(key, root.dataset.theme)
      } catch {}
    }
    if (!button) return
    button.title = en
      ? light
        ? 'Switch to dark mode'
        : 'Switch to light mode'
      : light
        ? '切换到深色'
        : '切换到浅色'
    button.setAttribute('aria-label', button.title)
    button.hidden = false
    if (local) {
      for (const a of document.querySelectorAll('a[href]')) {
        if (a.protocol !== 'file:' || !a.pathname.endsWith('.html') || a.pathname === location.pathname)
          continue
        const next = new URL(a.href)
        next.searchParams.set('theme', root.dataset.theme)
        next.searchParams.set('lang', a.hreflang || current)
        a.href = next.href
      }
    }
  }
  const explicit = ['light', 'dark'].includes(requested)
  apply(explicit ? requested : preference(), explicit)
  document.addEventListener('DOMContentLoaded', () => {
    const toggle = document.querySelector('header a.language')
    toggle.title = en ? '切换为简体中文' : 'Switch to English'
    const link = new URL(toggle.href)
    link.searchParams.set('lang', alternate)
    toggle.href = link.href
    toggle.insertAdjacentHTML(
      'afterbegin',
      '<svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></svg>',
    )
    button = document.getElementById('theme')
    button.innerHTML =
      '<svg aria-hidden="true" viewBox="0 0 24 24"><g class="sun"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4L19 5"/></g><path class="moon" d="M20.9 13.2A9 9 0 0 1 10.8 3.1a9 9 0 1 0 10.1 10.1Z"/></svg>'
    apply(root.dataset.theme)
    button.addEventListener('click', () => apply(root.dataset.theme === 'light' ? 'dark' : 'light', true))
  })
  window.addEventListener('storage', (event) => {
    if (event.key === key) apply(event.newValue)
  })
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && preference()) apply(preference())
  })
})()
