import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { isolatedProfile } from './host-fixture.mjs'
import { createRelay } from '../relay/server.mjs'
import { openGateway } from '../gateway/index.mjs'
import { attach } from '../scripts/mcp-client.mjs'

// Two independent client profiles and a real loopback relay. Never open a user's project.
export async function libraryPair(t) {
  const { root, cleanup } = isolatedProfile()
  const clients = [],
    users = [],
    errors = []
  let relay, browser
  t.after(async () => {
    await browser?.close()
    await Promise.all(clients.map((stop) => stop()))
    await Promise.all(users.map((g) => g.close()))
    await relay?.close()
    cleanup()
  })
  relay = await createRelay({ port: 0, dbPath: join(root, 'team.sqlite') })
  for (const name of ['author', 'reviewer']) {
    users.push(
      await openGateway({
        dir: join(root, name),
        demo: false,
        sessionRegistry: join(root, name, 'sessions'),
      }),
    )
  }
  const [a, b] = users
  const { id: projectId } = await a.action('createProject', { name: '开发者平台', owner: 'Alex' })
  const { invite } = await a.action('hostProject', { projectId, url: relay.url })
  await b.action('joinProject', { url: relay.url, owner: 'Sam', invite })
  const spaceId = (await a.action('state', { projectId })).spaces[0].id
  const agent = async (name) => {
    const { id } = await a.action('addAgent', { projectId, name, host: 'Other', spaceIds: [spaceId] })
    return attach(a, projectId, id, clients)
  }
  const library = (op, data = {}) => b.action('library', { projectId, op, expectedTeam: true, ...data })
  const read = (path, version) => library('read', { path, version })
  const save = (path, content, base = 0) => library('save', { path, content, base })
  browser = await chromium.launch({ headless: true, channel: process.env.WORKSPACE_BROWSER || 'msedge' })
  const page = await browser.newPage({ viewport: { width: 1260, height: 800 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(6500)
  page.on('pageerror', (e) => errors.push(e.message))
  const start = () => page.goto(a.url)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const shot = async (name) => {
    await page.mouse.move(1, 1)
    await page.screenshot({ animations: 'disabled', path: 'artifacts/ux-' + name + '.png' })
  }
  return { page, agent, read, save, library, start, errors, button, shot, spaceId }
}
