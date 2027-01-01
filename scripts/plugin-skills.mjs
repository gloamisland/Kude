import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Hosts add their own plugin namespace. Keeping the source prefix in a
// packaged skill would register e.g. kude:kude-find in the host picker.
export async function stageSkills(root, plugin) {
  for (const name of ['dig', 'find', 'update', 'handoff']) {
    const dir = join(plugin, 'skills', name)
    const body = await readFile(join(root, 'skills', 'kude-' + name, 'SKILL.md'), 'utf8')
    const staged = body.replace(/^name: kude-([a-z]+)\r?$/m, 'name: $1')
    if (!staged.includes('name: ' + name + '\n')) throw Error('Invalid skill name: ' + name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), staged)
  }
}
