#!/usr/bin/env node
import { resolve, join } from 'node:path'
import { mkdir, writeFile, readFile, lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { validateDriverManifest, activateDriver } from './index.mjs'

const [operation, dir, id, label] = process.argv.slice(2)
const usage =
  'workspace-driver init <目录> <id> [名称] | check <目录> | probe <目录> --trust | pack <目录> <新目录>'
async function save(target, manifest, bytes) {
  await mkdir(target, { recursive: false })
  await writeFile(join(target, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  await writeFile(join(target, 'driver.mjs'), bytes, { flag: 'wx' })
}
async function main() {
  if (!dir) throw Error(usage)
  const root = resolve(dir)
  if (operation === 'init') {
    const manifest = validateDriverManifest({
      schemaVersion: 1,
      id,
      label: label || id,
      version: '1.0.0',
      sessionEnv: (id || '').toUpperCase().replaceAll('-', '_') + '_SESSION_ID',
      shell: 'tools',
    })
    await save(root, manifest, await readFile(new URL('./template/driver.mjs', import.meta.url)))
    console.log('已生成', root, '· 已启用结构化项目工具')
    return
  }
  if (!['check', 'probe', 'pack'].includes(operation)) throw Error(usage)
  for (const [name, limit] of [
    ['plugin.json', 16384],
    ['driver.mjs', 1048576],
  ]) {
    const stat = await lstat(join(root, name))
    if (!stat.isFile() || stat.size > limit || !stat.size) throw Error('无效的 ' + name)
  }
  const manifest = validateDriverManifest(JSON.parse(await readFile(join(root, 'plugin.json'), 'utf8')))
  const bytes = await readFile(join(root, 'driver.mjs'))
  const checked = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: bytes,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (checked.status !== 0) throw Error(checked.stderr || '驱动语法检查失败')
  console.log(manifest.id, manifest.version, 'SHA-256', createHash('sha256').update(bytes).digest('hex'))
  if (operation === 'pack') {
    if (!id) throw Error(usage)
    await save(resolve(id), manifest, bytes)
    console.log('分发目录已生成。仅包含 plugin.json 与 driver.mjs。')
  }
  if (operation === 'probe') {
    if (id !== '--trust') throw Error('探测会以当前账号运行插件代码。检查来源后再指定 --trust。')
    const timeout = setTimeout(() => {
      console.error('探测超时')
      process.exit(1)
    }, 6000)
    const api = await activateDriver(bytes.toString('base64'), manifest)
    try {
      const rows = await api.discover({ signal: AbortSignal.timeout(5000) })
      if (
        !Array.isArray(rows) ||
        rows.length > 512 ||
        rows.some(
          (r) =>
            typeof r?.id !== 'string' ||
            !/^[A-Za-z0-9._:-]{1,128}$/.test(r.id) ||
            typeof r.available !== 'boolean',
        ) ||
        new Set(rows.map((r) => r.id)).size !== rows.length
      )
        throw Error('发现结果不合法或有重复身份')
      console.log(
        '发现',
        rows.length,
        '个会话，可用',
        rows.filter((r) => r.available).length,
        '个。未调用 deliver。',
      )
    } finally {
      await api.dispose?.()
      clearTimeout(timeout)
    }
  }
}
main().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
