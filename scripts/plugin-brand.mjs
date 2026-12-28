import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// Source READMEs point at the canonical artwork. Installed copies must work offline.
export async function brandPlugin(root, host, out, icon) {
  const file = join(out, icon)
  const artwork = icon.endsWith('.svg') ? 'website/assets/mark.svg' : 'desktop/icon.png'
  await mkdir(dirname(file), { recursive: true })
  await copyFile(join(root, artwork), file)
  const readme = await readFile(join(root, 'plugins/agents', host, 'README.md'), 'utf8')
  await writeFile(join(out, 'README.md'), readme.replace('../../../desktop/icon.png', icon))
}
