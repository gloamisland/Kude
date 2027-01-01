import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assets,
  preview,
  editions,
  digest,
  folder,
  requirePublication,
  settings,
  tag,
  validate,
  version,
} from './release-channel.mjs'

export function checkPrevious(latest, config) {
  const previous = latest.version
  assert.match(previous, /^\d+\.\d+\.\d+$/)
  const parts = previous.split('.').map(Number)
  const delta = version
    .split('.')
    .map((part, i) => Number(part) - parts[i])
    .find(Boolean)
  assert.ok(delta > 0, 'Only a higher stable version can become latest')
  assert.equal(latest.kude_key_id, config.keyId, 'Signing key changed. Plan a transition before release.')
}

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'inherit'] })
}

export function publish(run, dir, repo, sha, config) {
  const api = (path) => JSON.parse(run('api', 'repos/' + repo + '/' + path))
  const verifyTag = () => {
    let ref = api('git/ref/tags/' + tag).object
    if (ref.type === 'tag') ref = api('git/tags/' + ref.sha).object
    assert.equal(ref.type, 'commit')
    assert.equal(ref.sha, sha, 'Tag moved')
  }
  validate(dir, config)
  verifyTag()
  const releases = JSON.parse(
    run('release', 'list', '-R', repo, '--limit', '100', '--json', 'isLatest,tagName,isDraft,isPrerelease'),
  )
  assert.ok(!releases.some((r) => r.tagName === tag), 'Existing release or draft. Review before retrying.')
  const scratch = mkdtempSync(join(tmpdir(), 'kude-draft-'))
  try {
    if (!preview && (releases.some((r) => !r.isDraft && !r.isPrerelease) || releases.length === 100)) {
      const latest = api('releases/latest')
      const file = join(scratch, 'previous.json')
      run('release', 'download', latest.tag_name, '-R', repo, '-p', 'latest.json', '-O', file)
      const previous = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(latest.tag_name, 'v' + previous.version)
      checkPrevious(previous, config)
    }
    run(
      'release',
      'create',
      tag,
      '-R',
      repo,
      '--draft',
      '--verify-tag',
      '--title',
      'Kude ' + version + (preview ? ' Preview' : ''),
      '--generate-notes',
      '--notes',
      [
        '把文档和对话里的经验整理进项目资料库，让同事和他们的 Agent 查阅、核实和更新。需要一起讨论时，再把会话接入协作空间。',
        'Build a shared project library from documents and conversations. Invite your teammates and their agents into a space when you need to work through a question.',
        '### Windows x64',
        '- [下载安装包 / Download setup](https://github.com/' + repo + '/releases/download/' + tag + '/Kude-' + version + '-win-x64-setup.exe)',
        '- 桌面端需要 WebView2，无需另装 Node.js。 / The desktop app requires WebView2 and runs without Node.js.',
        '- 从 0.79.0 或更早版本升级，请备份数据、从托盘退出 Kude，在原安装目录手动安装一次。 / From 0.79.0 or earlier, back up your data, quit Kude from the tray and run setup once in the original folder.',
        '- 自托管团队服务请下载 relay.zip。 / Download the relay ZIP for self-hosting.',
        'Windows 程序未签名，可能出现 SmartScreen 提示。请核对 SHA256SUMS。 / Windows binaries are unsigned. SmartScreen may warn. Check SHA256SUMS.',
        ...(preview ? ['安装版自动检查并验证预览更新，确认后重启。便携版需手动更新。 / Installed previews check for signed updates automatically. Portable copies update manually.'] : []),
        '### Agent 插件 / Agent extensions',
        '打开 Kude → Agent 插件，选择 Codex、Claude Code 或 DeepSeek Harness，点击「安装」或「更新」。 / Open Agent plugins in Kude, select your app, then choose Install or Update.',
      ].join('\n\n'),
      ...(preview ? ['--prerelease'] : []),
      ...assets.map((name) => join(dir, name)),
    )
    const downloaded = join(scratch, 'assets')
    run('release', 'download', tag, '-R', repo, '--dir', downloaded)
    validate(downloaded, config)
    for (const file of assets) assert.equal(digest(join(downloaded, file)), digest(join(dir, file)), file)
    verifyTag()
    if (preview) {
      run('release', 'edit', tag, '-R', repo, '--draft=false', '--prerelease', '--latest=false')
      assert.equal(api('releases/tags/' + tag).prerelease, true)
    } else {
      run('release', 'edit', tag, '-R', repo, '--draft=false', '--latest')
      assert.equal(api('releases/latest').tag_name, tag)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  requirePublication()
  publish(gh, folder, process.env.GITHUB_REPOSITORY, process.env.GITHUB_SHA, settings())
  validate()
  for (const { feed: name } of editions) {
    const feed = new URL(name, preview ? settings().url : settings().feed).href
    for (let i = 0; i < 6; i++) {
      try {
        const res = await fetch(feed, { signal: AbortSignal.timeout(15000), cache: 'no-store' })
        assert.ok(res.ok)
        assert.deepEqual(await res.json(), JSON.parse(readFileSync(join(folder, name), 'utf8')))
        console.log('Published and verified · ' + feed)
        break
      } catch (err) {
        if (i === 5)
          throw Error('Already published. Inspect the public feed before retrying.', { cause: err })
        await new Promise((r) => setTimeout(r, 10000))
      }
    }
  }
}
