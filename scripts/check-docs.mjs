import { readFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, relative, isAbsolute } from 'node:path'
import assert from 'node:assert/strict'
import { parse } from 'yaml'
import { marked } from 'marked'
import { buildSite, siteLinks, pages, publishedTag } from './site.mjs'
import { sources } from './source.mjs'
import { tools } from '../gateway/tools.mjs'

const read = (path) => readFile(path, 'utf8')
const manifest = JSON.parse(await read('package.json'))
const lock = JSON.parse(await read('package-lock.json'))
assert.equal(manifest.license, 'MIT')
for (const file of ['sdk/LICENSE', 'website/LICENSE.txt'])
  assert.equal(await read('LICENSE'), await read(file))
const rustVersion = (await read('rust-toolchain.toml')).match(/^channel = "(\d+\.\d+\.\d+)"$/m)?.[1]
assert.ok(rustVersion, 'rustup requires a channel without the host triple in rust-toolchain.toml')
for (const f of ['package.json', 'scripts/package.mjs', 'scripts/verify-channel.mjs'])
  assert.ok((await read(f)).includes('+' + rustVersion + '-x86_64-pc-windows-msvc'), f + ' Rust version')
assert.equal(manifest.version, lock.version)
assert.equal(manifest.name, lock.name)
assert.equal(manifest.name, lock.packages[''].name)
assert.equal(manifest.version, lock.packages[''].version)
for (const file of ['README.md', 'README.en.md']) {
  const body = await read(file)
  const expectedDiagram = file === 'README.md' ? 'flow.png' : 'flow-en.png'
  assert.ok(body.includes('](website/assets/' + expectedDiagram + ')'), file + ' missing diagram')
  const names = body.match(/Kude-[\d.]+-win-x64-setup\.exe/g)
  assert.deepEqual(
    names,
    ['Kude-' + manifest.version + '-win-x64-setup.exe'],
    file + ' Windows package version',
  )
}
for (const file of ['CHANGELOG.md', 'docs/upgrade.md', 'docs/relay.md']) {
  assert.ok((await read(file)).slice(0, 140).includes(manifest.version), file + ' version')
}
const homepage = await read('website/index.html')
// Public entry points should work from an extracted archive. Keep their
// examples and links self-contained. Release links come from the build.
for (const file of ['README.md', 'README.en.md', 'website/index.html', 'website/en.html']) {
  const body = await read(file)
  const downloads = '](https://github.com/gloamisland/Kude/releases)'
  const home = '](https://gloamisland.github.io/Kude/' + (file === 'README.en.md' ? 'en.html' : '') + ')'
  if (file.startsWith('README')) {
    for (const link of [downloads, home]) assert.ok(body.includes(link), file + ' missing ' + link)
    for (const asset of ['desktop/icon.png', 'website/assets/island.png']) {
      assert.ok(body.includes('src="' + asset + '"') && sources.includes(asset))
    }
  }
  assert.doesNotMatch(file.startsWith('README') ? body.replace(downloads, '').replace(home, '') : body, /(?:\]\(|(?:href|src)=["'])https?:\/\//i, file + ' external link')
}
const destinations = siteLinks({ repo: 'example/demo', release: true })
for (const [, key] of homepage.matchAll(/data-target="([^"]+)"/g))
  assert.ok(Object.hasOwn(destinations, key), 'Unmapped homepage link ' + key)
const handbook = new Set(pages.map(([, slug]) => 'guide/' + slug + '.html'))
for (const target of Object.values(siteLinks()))
  assert.ok(handbook.has(target), 'Missing handbook target ' + target)
for (const [site, readme] of [[homepage, 'README.md'], [await read('website/en.html'), 'README.en.md']]) {
  const headline = site
    .match(/<h1 id="intro">([\s\S]*?)<\/h1>/)[1]
    .replace(/<[^>]+>/g, '')
    .trim()
  for (const file of [readme, 'scripts/package.mjs'])
    assert.ok((await read(file)).includes(headline), 'Headline drift: ' + file)
}
for (const file of sources) {
  if (file.endsWith('.png') || file.endsWith('.mp4')) continue
  const body = await read(file)
  const markers = [
    /-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----/,
    /\bgh[pousr]_[a-zA-Z0-9]{35,}/,
    /github_pat_[a-zA-Z0-9_]{50,}/,
    /sk-(?:proj-)?[a-zA-Z0-9_-]{40,}/,
    /[A-Z]:[\\/]+Users[\\/]+[a-z0-9_~-]+[\\/]/i,
  ]
  for (const re of markers) assert.ok(!re.test(body), 'Inspect potential private content in ' + file)
}
assert.equal(sources.length, new Set(sources).size)
const skill = await read('skills/project-collaboration/SKILL.md')
const meta = parse(skill.match(/^---\r?\n([\s\S]*?)\r?\n---/)[1])
assert.deepEqual(Object.keys(meta).sort(), ['description', 'name'])
assert.equal(meta.name, 'project-collaboration')
assert.ok(meta.description.length > 0 && meta.description.length <= 1024 && !/[<>]/.test(meta.description))
assert.doesNotMatch(skill, /TODO|\[INSERT/)
for (const name of [
  'project_guide',
  'project_context',
  'space_brief',
  'find_context',
  'read_file',
  'check_updates',
  'ask',
  'read_question',
]) {
  assert.ok(skill.includes('`' + name + '`') && tools.some((t) => t.name === name), name)
}
// The handbook describes the actual gateway contract. A changed tool needs a matching entry.
for (const reference of ['docs/tools.md', 'docs/en/tools.md']) {
  const documented = [...(await read(reference)).matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1])
  assert.deepEqual(
    documented.sort(),
    tools.map((tool) => tool.name).sort(),
    'Tool reference differs from gateway',
  )
}
const internal = /^(?:maintainers\/|docs\/(?:field-test|alignment|publishing|testing)\.md$)/
assert.ok(
  !sources.some((name) => internal.test(name)),
  'Internal documents must stay outside public releases',
)
for (const path of [
  'README.md',
  'README.en.md',
  'CHANGELOG.md',
  'website/index.html',
  ...pages.map(([source]) => source),
]) {
  const body = await read(path)
  assert.doesNotMatch(
    body,
    /官网与仓库发布|真实会话实测|脚本模拟|模拟模型|npm run try|npm run smoke:|node --test test\//,
    path,
  )
}
for (const file of sources.filter((name) => name.endsWith('.md'))) {
  const body = await read(file)
  const hrefs = []
  marked.walkTokens(marked.lexer(body), (token) => {
    if (token.type === 'link' || token.type === 'image') hrefs.push(token.href)
  })
  for (const href of hrefs) {
    const link = href.split('#')[0]
    if (!link || /^(?:https?:|mailto:)/.test(link)) continue
    const destination = relative(process.cwd(), resolve(dirname(file), link)).replaceAll('\\', '/')
    assert.ok(sources.includes(destination), file + ' missing published link ' + href)
  }
}
const issues = new Set()
for (const path of sources) {
  assert.ok((await stat(path)).isFile(), path)
  if (!path.startsWith('.github/') || !path.endsWith('.yml')) continue
  const doc = parse(await read(path))
  if (path.includes('/ISSUE_TEMPLATE/')) {
    assert.ok(doc.name && doc.description && doc.body.length)
    const fields = doc.body.filter((field) => field.type !== 'markdown')
    assert.equal(new Set(fields.map((f) => f.id)).size, fields.length)
    assert.ok(!issues.has(doc.name))
    issues.add(doc.name)
  } else {
    assert.equal(doc.permissions.contents, 'read')
    for (const job of Object.values(doc.jobs)) {
      for (const step of job.steps || []) {
        for (const call of (step.run || '').matchAll(/npm run ([\w:-]+)/g))
          assert.ok(manifest.scripts[call[1]], call[1])
      }
    }
    if (path.endsWith('pages.yml')) {
      assert.deepEqual(Object.keys(doc.on), ['workflow_dispatch', 'workflow_run'])
      assert.deepEqual(doc.on.workflow_run, { workflows: ['Verify Kude', 'Release Kude'], types: ['completed'] })
      assert.ok(doc.jobs.build.if.includes("workflow_run.conclusion == 'success'"))
      assert.ok(doc.jobs.build.if.includes("workflow_run.event == 'push'"))
      assert.ok(doc.jobs.build.if.includes('workflow_run.head_repository.full_name == github.repository'))
      assert.ok(doc.jobs.build.steps.some(step => step.id === 'ready' && step.run.includes('WORKSPACE_RELEASE')))
      assert.equal(doc.jobs.deploy.if, "needs.build.outputs.publish == 'true'")
      assert.equal(doc.jobs.build.permissions.pages, 'read')
      assert.equal(doc.jobs.deploy.permissions.pages, 'write')
      assert.equal(doc.jobs.deploy.needs, 'build')
    }
  }
}
assert.equal(issues.size, 2)
assert.throws(() => siteLinks({ repo: '../arbitrary' }))
const repo = 'example/demo'
assert.equal(siteLinks({ repo }).download, undefined)
assert.match(
  siteLinks({ repo, release: true }).download,
  /^https:\/\/github.com\/example\/demo\/releases\/download\/v[\d.]+\/Kude-[\d.]+-win-x64-setup.exe$/,
)
const stable = 'v' + manifest.version
const preview = 'preview-' + stable
const previewLinks = siteLinks({ repo, release: preview })
const assets = ['download', 'relay', 'source', 'checksums'].map((key) => {
  const url = new URL(previewLinks[key])
  assert.equal(url.origin, 'https://github.com')
  assert.ok(url.pathname.startsWith('/' + repo + '/releases/download/' + preview + '/Kude-' + manifest.version + '-'))
  return { name: url.pathname.split('/').at(-1), state: 'uploaded', size: 10 }
})
const candidate = { tag_name: preview, prerelease: true, draft: false, assets }
assert.equal(publishedTag([candidate]), preview)
assert.equal(publishedTag([candidate, { ...candidate, tag_name: stable, prerelease: false }]), stable)
for (const change of [{ draft: true }, { prerelease: false }, { assets: assets.slice(1) }, { tag_name: 'preview-v0.0.0' }])
  assert.equal(publishedTag([{ ...candidate, ...change }]), undefined)
assert.throws(() => siteLinks({ repo, release: '../bad' }))
const root = await mkdtemp(join(tmpdir(), 'workspace-pages-'))
try {
  await buildSite(root)
  const files = ['index.html', 'en.html', ...pages.map(([, id]) => 'guide/' + id + '.html')]
  let checked = 0
  for (const file of files) {
    const html = await read(join(root, file))
    const english = file === 'en.html' || file.startsWith('guide/en-')
    const other = file.startsWith('guide/')
      ? 'guide/' + (english ? '' : 'en-') + file.replace(/^guide\/(en-)?/, '')
      : english
        ? 'index.html'
        : 'en.html'
    assert.ok(
      html.includes(
        'hreflang="' +
          (english ? 'zh-CN' : 'en') +
          '" href="' +
          (file.startsWith('guide/') ? other.slice(6) : other) +
          '"',
      ),
      file,
    )
    for (const [, dest] of html.matchAll(/<a (?![^>]*hreflang)[^>]*href="([^"]+\.html)"/g)) {
      const name = dest.split('/').at(-1)
      assert.equal(name === 'en.html' || name.startsWith('en-'), english, file + ' mixed language: ' + dest)
    }
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
    assert.equal(ids.length, new Set(ids).size, file + ' duplicate IDs')
    for (const m of html.matchAll(/\s(href|src)="([^"]+)"/g)) {
      const url = m[2]
      if (m[1] === 'href' && /^https?:\/\//.test(url)) continue
      assert.ok(!url.includes(':'), file + ' external asset ' + url)
      const [target, anchor] = url.split('#')
      const path = target ? resolve(root, dirname(file), target) : join(root, file)
      const rel = relative(root, path)
      assert.ok(!rel.startsWith('..') && !isAbsolute(rel))
      assert.ok((await stat(path)).isFile(), url)
      if (anchor)
        assert.ok((await read(path)).includes('id="' + anchor + '"'), file + ' missing anchor ' + anchor)
      checked++
    }
  }
  const search = []
  for (const name of ['search-index.js', 'search-en.js']) {
    const index = JSON.parse((await read(join(root, 'guide', name))).split(' = ').slice(1).join(' = '))
    assert.ok(
      index.length > 0 && index.every((item) => item.url.startsWith('en-') === (name === 'search-en.js')),
    )
    search.push(...index)
  }
  for (const item of search) {
    const [file, anchor] = item.url.split('#')
    assert.ok((await read(join(root, 'guide', file))).includes('id="' + anchor + '"'), item.url)
  }
  console.log(
    'Checked ' +
      checked +
      ' links and assets, ' +
      search.length +
      ' search destinations, repository templates and ' +
      sources.length +
      ' release files',
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
