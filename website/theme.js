// Run before first paint. Some browsers isolate storage for each file in offline help.
;(() => {
  // GitHub Octicons · https://github.com/primer/octicons/blob/main/icons/mark-github-16.svg
  /*
   * MIT License
   *
   * Copyright (c) 2026 GitHub Inc.
   *
   * Permission is hereby granted, free of charge, to any person obtaining a copy
   * of this software and associated documentation files (the "Software"), to deal
   * in the Software without restriction, including without limitation the rights
   * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
   * copies of the Software, and to permit persons to whom the Software is
   * furnished to do so, subject to the following conditions:
   *
   * The above copyright notice and this permission notice shall be included in all
   * copies or substantial portions of the Software.
   *
   * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
   * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
   * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
   * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
   * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
   * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
   * SOFTWARE.
   */
  function repositoryButton() {
    const link = document.createElement('a')
    link.className = 'repository'
    link.href = window.WORKSPACE_LINKS?.repo || 'https://github.com/gloamisland/Kude'
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.title = en ? 'View Kude on GitHub' : '在 GitHub 查看 Kude'
    link.setAttribute('aria-label', link.title)
    link.innerHTML = '<svg aria-hidden="true" viewBox="0 0 16 16" width="19" height="19"><path d="M6.766 11.328c-2.063-.25-3.516-1.734-3.516-3.656 0-.781.281-1.625.75-2.188-.203-.515-.172-1.609.063-2.062.625-.078 1.468.25 1.968.703.594-.187 1.219-.281 1.985-.281.765 0 1.39.094 1.953.265.484-.437 1.344-.765 1.969-.687.218.422.25 1.515.046 2.047.5.593.766 1.39.766 2.203 0 1.922-1.453 3.375-3.547 3.64.531.344.89 1.094.89 1.954v1.625c0 .468.391.734.86.547C13.781 14.359 16 11.53 16 8.03 16 3.61 12.406 0 7.984 0 3.563 0 0 3.61 0 8.031a7.88 7.88 0 0 0 5.172 7.422c.422.156.828-.125.828-.547v-1.25c-.219.094-.5.156-.75.156-1.031 0-1.64-.562-2.078-1.609-.172-.422-.36-.672-.719-.719-.187-.015-.25-.093-.25-.187 0-.188.313-.328.625-.328.453 0 .844.281 1.25.86.313.452.64.655 1.031.655s.641-.14 1-.5c.266-.265.47-.5.657-.656"/></svg>'
    return link
  }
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
    button.before(repositoryButton())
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
