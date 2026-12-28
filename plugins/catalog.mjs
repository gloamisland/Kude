import { validateDriverManifest, definePlugin } from '../sdk/index.mjs'
import codex from './kude/codex/plugin.json' with { type: 'json' }
import codexPolicy from './kude/codex/desktop.json' with { type: 'json' }
import claude from './kude/claude/plugin.json' with { type: 'json' }
import claudePolicy from './kude/claude/desktop.json' with { type: 'json' }
import harness from './kude/deepseek-harness/plugin.json' with { type: 'json' }

// Only packaged descriptors may declare trusted launcher capabilities.
// Local installations pass the same SDK validation without desktop overrides.
function packaged(manifest, policy = {}) {
  const driver = validateDriverManifest(manifest)
  if (!manifest.format) delete driver.format
  return definePlugin({
    host: 'Other',
    capabilities: ['discover', 'notify', 'mcp'],
    ...policy,
    ...driver,
    driver: driver.id,
    ...(driver.transport === 'registered' ? {} : { module: '../plugins/kude/' + driver.id + '/driver.mjs' }),
  })
}
export const packagedDrivers = [
  packaged(codex, codexPolicy),
  packaged(claude, claudePolicy),
  packaged(harness),
]
