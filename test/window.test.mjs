import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  loadNotch,
  saveNotch,
  loadWindow,
  placement,
  saveWindow,
  fitWindow,
} from '../desktop/window-state.mjs'

const screen = { x: 0, y: 0, width: 1920, height: 1040 }
const left = { x: -1280, y: -20, width: 1280, height: 910 }
test('window placement survives unplug, negative coordinates, scaling and small work areas', () => {
  const layout = { x: -1210, y: 30, width: 1030, height: 740 }
  const min = { minWidth: 800, minHeight: 560 }
  assert.deepEqual(placement(layout, screen, [left]), { ...layout, ...min })
  assert.deepEqual(placement(layout, screen), { ...layout, x: 445, y: 150, ...min })
  assert.deepEqual(placement({ ...layout, width: 1320, y: -24 }, screen, [left]), {
    ...left,
    height: 740,
    ...min,
  })
  assert.deepEqual(placement(null, { ...screen, width: 740, height: 503 }), {
    x: 0,
    y: 0,
    width: 740,
    height: 503,
    minWidth: 740,
    minHeight: 503,
  })
  assert.deepEqual(placement({ x: 0, y: null }, screen), { x: 280, y: 80, width: 1360, height: 880, ...min })
})
test('window preferences store only normal bounds and maximization, tolerate corrupted local state', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-window-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  saveWindow(dir, {
    isDestroyed: () => false,
    isMaximized: () => true,
    getNormalBounds: () => ({ ...screen, extra: 'ignore' }),
  })
  assert.deepEqual(loadWindow(dir), { ...screen, maximized: true })
  writeFileSync(join(dir, 'window.json'), '{')
  assert.equal(loadWindow(dir), undefined)
})
test('fractional scale borders do not grow the saved layout on every launch', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-fraction-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const layout = placement(null, screen)
  const win = {
    isDestroyed: () => false,
    isMaximized: () => false,
    getNormalBounds: () => ({ ...bounds }),
    setBounds: (r) => {
      bounds = { ...r, width: r.width + 2, height: r.height + 1 }
    },
  }
  let bounds
  for (let i = 0; i < 4; i++) {
    const target = placement(loadWindow(dir), screen)
    bounds = { ...target, width: target.width + 4, height: target.height + 3 }
    fitWindow(win, target)
    assert.equal(bounds.width, layout.width)
    assert.equal(bounds.height, layout.height)
    saveWindow(dir, win)
  }
})

test('top reminder preference stays local and requires a real boolean', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-reminder-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(loadNotch(dir), false)
  writeFileSync(join(dir, 'island.json'), '{"enabled":true}')
  assert.equal(loadNotch(dir), true)
  assert.ok(saveNotch(dir, true))
  assert.equal(loadNotch(dir), true)
  assert.ok(saveNotch(dir, false))
  assert.equal(loadNotch(dir), false)
  writeFileSync(join(dir, 'notch.json'), '{"enabled":"false"}')
  assert.equal(loadNotch(dir), false)
  writeFileSync(join(dir, 'notch.json'), '{')
  assert.equal(loadNotch(dir), false)
})
