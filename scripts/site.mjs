import { readFile, copyFile, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve, posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Marked, Renderer } from 'marked'

const { version } = JSON.parse(await readFile('package.json', 'utf8'))
const chinese = [
  ['docs/index.md', 'index', '文档首页', '开始使用'],
  ['docs/upgrade.md', 'upgrade', '安装与更新'],
  ['docs/quickstart.md', 'quickstart', '第一次协作'],
  ['docs/joining.md', 'joining', '加入或邀请同事'],
  ['docs/hosts.md', 'hosts', '配置 Agent 插件', '接入会话'],
  ['docs/current.md', 'current', '接入已有会话'],
  ['docs/manual-connect.md', 'manual-connect', '手动接入其他工具'],
  ['docs/manual.md', 'manual', '项目与空间', '日常协作'],
  ['docs/inbox.md', 'inbox', '提问与跟进'],
  ['docs/live.md', 'live', '自动收信与答复'],
  ['docs/handoff.md', 'handoff', '接手与转交'],
  ['docs/desktop.md', 'desktop', '桌面与顶部提醒'],
  ['docs/knowledge.md', 'knowledge', '共享项目资料'],
  ['docs/troubleshooting.md', 'troubleshooting', '收不到消息怎么办', '排查问题'],
  ['docs/reliability.md', 'reliability', '离线与重连'],
  ['docs/privacy.md', 'privacy', '数据与权限', '团队与部署'],
  ['docs/relay.md', 'relay', '自托管中继'],
  ['docs/lan.md', 'lan', '局域网试用'],
  ['docs/how-it-works.md', 'how-it-works', 'Kude 怎么工作', '工作原理'],
  ['docs/tools.md', 'tools', 'MCP 与协作工具'],
  ['docs/architecture.md', 'architecture', '架构与消息传递', '开发者'],
  ['sdk/README.md', 'driver-sdk', '开发 Agent 插件'],
  ['docs/codex-live.md', 'codex-live', 'Codex 接入细节', null, 'current'],
  ['docs/claude-live.md', 'claude-live', 'Claude Code 接入细节', null, 'current'],
  ['SECURITY.md', 'security', '安全反馈', null, 'privacy'],
  ['docs/older-versions.md', 'older-versions', '早期版本迁移', null, 'upgrade'],
  ['docs/releases.md', 'changes', '版本记录', null, 'upgrade'],
]
const titles = {
  index: 'Docs home',
  'how-it-works': 'How Kude works',
  tools: 'MCP tools',
  quickstart: 'First collaboration',
  joining: 'Invite or join',
  current: 'Connect a session',
  hosts: 'Agent plugins',
  'manual-connect': 'Manual connections',
  manual: 'Projects and spaces',
  inbox: 'Questions and replies',
  handoff: 'Hand off a question',
  live: 'Automatic delivery',
  knowledge: 'Project knowledge',
  desktop: 'Desktop and Island',
  troubleshooting: 'Missing messages',
  privacy: 'Data and permissions',
  upgrade: 'Install and update',
  lan: 'LAN trial',
  relay: 'Host a relay',
  reliability: 'Offline delivery',
  architecture: 'Message flow',
  'driver-sdk': 'Agent driver SDK',
  'codex-live': 'Codex sessions',
  'claude-live': 'Claude Code sessions',
  security: 'Report a vulnerability',
  'older-versions': 'Legacy migration',
  changes: 'Release notes',
}
const groups = {
  'index': 'Get started',
  'hosts': 'Connect sessions',
  'manual': 'Collaboration',
  'troubleshooting': 'Troubleshooting',
  'privacy': 'Teams and hosting',
  'how-it-works': 'How it works',
  'architecture': 'Developers',
}
export const pages = [
  ...chinese,
  ...chinese.map(([, id, , , parent]) => [
    'docs/en/' + id + '.md',
    'en-' + id,
    titles[id],
    groups[id],
    parent && 'en-' + parent,
  ]),
]

// Preserve previously distributed offline links without publishing internal reports.
export const legacyGuides = {
  'field-test': 'quickstart',
  english: 'en-index',
  alignment: 'troubleshooting',
  publishing: 'index',
  contribute: 'index',
}
export const websiteFiles = [
  'LICENSE.txt',
  'index.html',
  'en.html',
  'theme.js',
  'theme.css',
  'site.css',
  'config.js',
  'main.js',
  ...[
    'mark.svg',
    'island.png',
    'activity-steps.png',
    'flow.png',
    'flow-en.png',
    'dark-agents.png',
    'dark-inbox.png',
    'dark-knowledge.png',
    'workspace-file.png',
    'workspace.png',
    'overview.png',
    'recent-answers.png',
    'one-reply.png',
    'notice-window.png',
    'owner-review.png',
    'answer-once.png',
    'current-session.png',
    'native-picker.png',
    'native-review.png',
    'native-ready.png',
    'guest-first.png',
    'decision-recover.png',
    'pair-confirm.png',
    'social.png',
    'social-en.png',
    'decision-draft.png',
    'question-review.png',
    'post-source.png',
    'link-published.png',
    'owner-note.png',
    'recovery-preview.png',
    'reconnect.png',
    'review.png',
    'published.png',
    'decision-draft-now.png',
    'review-now.png',
    'published-now.png',
  ].map((name) => 'assets/' + name),
]
// Publish only examples and reviewed illustrations. Never enumerate a user's data directory.
const examples = new Map([
  ['deploy/.env.example', 'environment.txt'],
  ['deploy/compose.yaml', 'compose.txt'],
  ['deploy/Dockerfile', 'dockerfile.txt'],
  ['deploy/kude-relay.service', 'kude-relay.service.txt'],
  ['relay/client.mjs', 'relay-client.txt'],
])
const escape = (x) =>
  x.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const plain = (s) =>
  s
    .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[\x60*#|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()

const downloads = {
  download: 'win-x64-setup.exe',
  lite: 'win-x64-lite-setup.exe',
  relay: 'relay.zip',
  source: 'source.zip',
  checksums: 'SHA256SUMS.txt',
}

const stableTag = 'v' + version
const previewTag = 'preview-' + stableTag
const packageName = (type) => 'Kude-' + version + '-' + type

// Only link complete, public releases of this version. Never trust an asset URL from metadata.
export function publishedTag(releases) {
  return [stableTag, previewTag].find((tag) =>
    releases.some((r) =>
      r.tag_name === tag && r.draft === false && r.prerelease === (tag === previewTag) &&
      Object.values(downloads).every((type) =>
        r.assets.some((a) => a.name === packageName(type) && a.state === 'uploaded' && a.size > 0),
      ),
    ),
  )
}

export function siteLinks({ repo, revision, release = false, local = false } = {}) {
  const links = {
    current: 'guide/current.html',
    example: 'guide/quickstart.html',
    activity: 'guide/desktop.html',
    concepts: 'guide/how-it-works.html',
    lan: 'guide/lan.html',
    sdk: 'guide/driver-sdk.html',
    privacy: 'guide/privacy.html',
    live: 'guide/live.html',
    guide: 'guide/index.html',
    quickstart: 'guide/quickstart.html',
    upgrade: 'guide/upgrade.html',
    docs: 'guide/relay.html',
    releases: 'guide/changes.html',
  }
  if (repo) {
    if (!/^[\w-]+\/[\w.-]+$/.test(repo) || repo.includes('..') || repo.endsWith('/.'))
      throw Error('仓库地址应为 owner/repo')
    links.repo = 'https://github.com/' + repo
    if (revision && /^[a-f\d]{40}$/i.test(revision))
      links.source = links.repo + '/archive/' + revision + '.zip'
  }
  if (release && (!repo || local)) throw Error('需指定唯一的发行仓库')
  const tag = release === true ? stableTag : release
  if (tag && ![stableTag, previewTag].includes(tag)) throw Error('Unknown release tag')
  for (const [key, type] of Object.entries(downloads)) {
    const name = packageName(type)
    if (local) {
      if (!existsSync(join('release', name))) throw Error('请先打包 ' + name)
      links[key] = '../../release/' + name
    } else if (tag) links[key] = links.repo + '/releases/download/' + tag + '/' + name
  }
  return links
}

export async function buildSite(out, opts = {}) {
  const links = siteLinks(opts)
  const guide = join(out, 'guide')
  const emblem = (await readFile('website/index.html', 'utf8')).match(
    /<symbol id="mark" viewBox="0 0 100 100">([\s\S]*?)<\/symbol>/,
  )[1]
  await mkdir(guide, { recursive: true })
  for (const file of websiteFiles) {
    if (file === 'config.js') continue
    await mkdir(dirname(join(out, file)), { recursive: true })
    await copyFile(join('website', file), join(out, file))
  }
  for (const name of ['index.html', 'en.html']) {
    const html = await readFile('website/' + name, 'utf8')
    if (!html.includes('v' + version)) throw Error('官网版本与 package.json 不一致')
    if (opts.baseURL) {
      const url = new URL(opts.baseURL)
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw Error('请使用 HTTPS 站点根地址')
      if (!url.pathname.endsWith('/')) url.pathname += '/'
      const languageLinks = ['zh-CN', 'en'].map(
        (lang, i) =>
          '<link rel="alternate" hreflang="' +
          lang +
          '" href="' +
          escape(new URL(i ? 'en.html' : './', url).href) +
          '" />',
      )
      if (name === 'en.html') url.pathname += name
      const meta = [
        '<link rel="canonical" href="' + escape(url.href) + '" />',
        '<meta property="og:url" content="' + escape(url.href) + '" />',
        '<meta property="og:image" content="' +
          escape(new URL(name === 'en.html' ? 'assets/social-en.png' : 'assets/social.png', url).href) +
          '" />',
        '<meta property="og:image:width" content="1280" />',
        '<meta property="og:image:height" content="640" />',
        '<meta name="twitter:card" content="summary_large_image" />',
      ]
      await writeFile(
        join(out, name),
        html
          .replace(/<link rel="alternate"[^>]*>/, () => languageLinks.join('\n'))
          .replace('</head>', () => meta.join('\n') + '\n</head>'),
      )
    }
  }
  if (opts.baseURL) {
    const home = escape(new URL(opts.baseURL).href.replace(/\/?$/, '/'))
    await writeFile(join(out, '404.html'), `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>404 · Kude</title>
<style>body{color-scheme:light dark;background:Canvas;color:CanvasText;margin:0;display:grid;min-height:100svh;place-items:center;font:1rem/1.7 system-ui}main{padding:2rem}img{vertical-align:middle;margin-right:.6rem}h1{font-size:clamp(1.5rem,5vw,2.4rem)}a{color:inherit;text-underline-offset:.4em;margin-right:1.5rem}a:hover{color:#db712c}</style>
<main><strong><img src="${home}assets/mark.svg" width="32" height="32" alt="">Kude</strong>
<h1>404 · 找不到此页面</h1><p lang="en">We couldn’t find this page.</p>
<a href="${home}">返回首页</a><a href="${home}en.html" lang="en">Home</a></main></html>`)
  }
  await writeFile(join(out, 'config.js'), 'window.WORKSPACE_LINKS = ' + JSON.stringify(links, null, 2) + '\n')
  for (const asset of ['guide.css', 'guide.js']) await copyFile(join('scripts', asset), join(guide, asset))
  for (const [src, dest] of examples) await copyFile(src, join(guide, dest))
  for (const [from, to] of Object.entries(legacyGuides)) {
    if (from !== 'english' && !existsSync(join(guide, from + '.html'))) continue
    const target = to + '.html' + (from === 'english' ? '?lang=en' : '')
    await writeFile(
      join(guide, from + '.html'),
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="robots" content="noindex">' +
        '<meta http-equiv="refresh" content="0;url=' +
        target +
        '"><title>Kude 文档</title>' +
        '<a href="' +
        target +
        '">打开新版指南</a></html>',
    )
  }
  const indices = [[], []]
  for (const [source, slug, title, , parent] of pages) {
    const en = slug.startsWith('en-')
    const base = slug.replace(/^en-/, '')
    const prefix = en ? 'en-' : ''
    const other = (en ? '' : 'en-') + base + '.html'
    const alternate = en ? 'zh-CN' : 'en'
    const lookup = indices[Number(en)]
    if (!title) throw Error('Missing title: ' + source)
    const body = await readFile(source, 'utf8')
    const current = slug + '.html'
    const anchors = new Map()
    const resolveLink = (href) => {
      if (href.startsWith('#')) {
        const id = anchors.get(decodeURIComponent(href.slice(1)))
        if (id) return '#' + id
        throw Error(source + ' 找不到页内标题 ' + href)
      }
      if (/^https:\/\//.test(href) || href === 'http://127.0.0.1:4860/healthz') return href
      const file = posix.normalize(posix.join(posix.dirname(source), href))
      const doc = pages.find((d) => d[0] === file)
      if (doc) return doc[1] + '.html'
      if (examples.has(file)) return examples.get(file)
      if (file.startsWith('website/assets/') && websiteFiles.includes(file.slice(8)))
        return '../' + file.slice(8)
      throw Error(source + ' 链接无对应静态资源 ' + href)
    }
    const renderer = new Renderer()
    for (const method of ['link', 'image']) {
      renderer[method] = function (token) {
        return Renderer.prototype[method].call(this, { ...token, href: resolveLink(token.href) })
      }
    }
    const sections = []
    renderer.heading = function (token) {
      const id = 'part-' + (sections.length + 1)
      sections.push({ id, title: plain(token.text), depth: token.depth })
      return (
        '<h' +
        token.depth +
        ' id="' +
        id +
        '">' +
        this.parser.parseInline(token.tokens) +
        '</h' +
        token.depth +
        '>'
      )
    }
    const md = new Marked({ renderer, gfm: true })
    const tokens = md.lexer(body)
    let segment
    let count = 0
    for (const token of tokens) {
      if (token.type === 'heading') {
        const id = 'part-' + ++count
        // Map simple GitHub heading links to the IDs used by the offline handbook.
        const name = plain(token.text)
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_ -]/gu, '')
          .replaceAll(' ', '-')
        if (!anchors.has(name)) anchors.set(name, id)
        segment = {
          title,
          sub: plain(token.text),
          url: current + '#' + id,
          text: '',
        }
        if (!['changes', 'older-versions'].includes(base)) lookup.push(segment)
      } else if (segment) segment.text += plain(token.raw) + ' '
    }
    const content = md.parser(tokens)
    if (!sections.length) throw Error(source + ' 缺少标题')
    const nav = pages
      .filter(([, id, , , parent]) => !parent && id.startsWith('en-') === en)
      .map(
        ([, id, label, group]) =>
          (group ? '<strong>' + group + '</strong>' : '') +
          '<a href="' +
          id +
          '.html" ' +
          (id === (parent || slug) ? 'aria-current="page"' : '') +
          '>' +
          label +
          '</a>',
      )
      .join('')
    const toc = sections
      .filter((h) => h.depth === 2)
      .map((h) => '<a href="#' + h.id + '">' + escape(h.title) + '</a>')
      .join('')
    const layout = `<!doctype html>
<html lang="${en ? 'en' : 'zh-CN'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self'; base-uri 'none'; connect-src 'none'">
<title>${title} · Kude</title><link rel="icon" href="../assets/mark.svg"><script src="../theme.js"></script>
<link rel="stylesheet" href="guide.css"><link rel="stylesheet" href="../theme.css">
<link rel="alternate" hreflang="${alternate}" href="${other}">
<script defer src="${en ? 'search-en' : 'search-index'}.js"></script><script defer src="guide.js"></script></head>
<body><header><div><a class="brand" href="../${en ? 'en' : 'index'}.html"><svg aria-hidden="true" viewBox="0 0 100 100" width="28" height="28">${emblem}</svg>Kude</a>
<a href="${prefix}index.html" class="home">${en ? 'Docs' : '文档'}</a><a class="version" href="${prefix}changes.html" aria-label="${en ? 'Release notes' : '版本记录'} v${version}">v${version}</a>
<div class="search"><input type="search" aria-label="${en ? 'Search docs' : '搜索文档'}" placeholder="${en ? 'Search　/' : '搜索文档　/'}" autocomplete="off" aria-controls="matches" aria-expanded="false" maxlength="128">
<div id="matches" hidden></div></div><a class="language" href="${other}" lang="${alternate}" hreflang="${alternate}">${en ? '中文' : 'English'}</a><button id="theme" type="button" hidden></button></div></header>
<div class="layout"><nav aria-label="${en ? 'Documentation' : '文档目录'}"><button class="menu" aria-expanded="false" aria-controls="chapters" hidden>${en ? 'Menu' : '目录'} · ${title}</button><div id="chapters">${nav}</div></nav><main data-guide="${base}">${content}<footer><a href="${prefix}index.html">${en ? 'Docs' : '文档'}</a><a href="${prefix}changes.html">${en ? 'Release notes' : '版本记录'}</a><a href="${prefix}security.html">${en ? 'Security' : '安全反馈'}</a></footer></main><aside>${toc ? '<small>' + (en ? 'On this page' : '本页内容') + '</small>' + toc : ''}</aside></div>
</body></html>`
    await writeFile(join(guide, current), layout)
  }
  for (const [i, index] of indices.entries()) {
    await writeFile(
      join(guide, i ? 'search-en.js' : 'search-index.js'),
      'window.WORKSPACE_DOCS = ' + JSON.stringify(index) + '\n',
    )
  }
  console.log(
    'Site OK · ' +
      pages.length +
      ' pages · ' +
      indices.flat().length +
      ' sections · ' +
      join(out, 'index.html'),
  )
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const local = process.argv.includes('--local')
  const pagesMode = process.argv.includes('--pages')
  if (pagesMode && !process.env.GITHUB_REPOSITORY) throw Error('Pages 需要 GITHUB_REPOSITORY')
  if (local && pagesMode) throw Error('请选择一种构建目标')
  await buildSite(resolve('artifacts', local ? 'local-site' : 'site'), {
    repo: pagesMode ? process.env.GITHUB_REPOSITORY : undefined,
    revision: pagesMode ? process.env.GITHUB_SHA : undefined,
    baseURL: pagesMode ? process.env.WORKSPACE_BASE_URL : undefined,
    local,
    release: pagesMode && process.env.WORKSPACE_RELEASE,
  })
}
