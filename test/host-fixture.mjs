import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import assert from 'node:assert/strict'

// No login tokens, API credentials, sessions, shell startup files, user config,
// host-specific environment variables or real credentials belong in this fixture.
export function isolatedProfile(t) {
  const parent = realpathSync(tmpdir())
  const root = realpathSync(mkdtempSync(join(parent, 'workspace-cli-')))
  const cwd = join(root, 'task')
  mkdirSync(cwd)
  const keep =
    /^(?:PATH|PATHEXT|SystemRoot|WINDIR|ComSpec|SystemDrive|OS|PROCESSOR_ARCHITECTURE|LANG|LC_ALL)$/i
  const props = {
    CODEX_HOME: join(root, 'codex'),
    CLAUDE_CONFIG_DIR: join(root, 'claude'),
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    APPDATA: join(root, 'home', 'roaming'),
    LOCALAPPDATA: join(root, 'home', 'local'),
    TMPDIR: join(root, 'tmp'),
    TEMP: join(root, 'tmp'),
    TMP: join(root, 'tmp'),
  }
  for (const dir of Object.values(props)) mkdirSync(dir, { recursive: true })
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k))),
    ...props,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
  }
  const cleanup = () => {
    assert.equal(dirname(realpathSync(root)), parent)
    assert.ok(root.startsWith(join(parent, 'workspace-cli-')))
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  return { root, cwd, env, cleanup }
}
