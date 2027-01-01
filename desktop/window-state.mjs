import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

function valid(bounds) {
  return (
    bounds &&
    ['x', 'y', 'width', 'height'].every(
      (k) => Number.isSafeInteger(bounds[k]) && Math.abs(bounds[k]) < 100000,
    ) &&
    bounds.width > 0 &&
    bounds.height > 0
  )
}

const limit = (n, lo, hi) => Math.min(Math.max(lo, n), hi)

// Display coordinates are in device-independent pixels, including negative positions.
// If a display has disappeared, center the window on the current primary display.
export function placement(previous, primary, others = []) {
  let area = primary
  let match = 0
  if (valid(previous))
    for (const display of [primary, ...others]) {
      const overlap = (axis) => {
        const key = axis === 'x' ? 'width' : 'height'
        return Math.max(
          0,
          Math.min(previous[axis] + previous[key], display[axis] + display[key]) -
            Math.max(previous[axis], display[axis]),
        )
      }
      const score = overlap('x') * overlap('y')
      if (score > match) {
        match = score
        area = display
      }
    }
  const minWidth = Math.min(800, area.width)
  const minHeight = Math.min(560, area.height)
  const width = limit(valid(previous) ? previous.width : 1360, minWidth, area.width)
  const height = limit(valid(previous) ? previous.height : 880, minHeight, area.height)
  const position = (key, free) =>
    match ? limit(previous[key], area[key], area[key] + free) : area[key] + Math.floor(free / 2)
  return {
    x: position('x', area.width - width),
    y: position('y', area.height - height),
    width,
    height,
    minWidth,
    minHeight,
  }
}
export function loadWindow(dir) {
  try {
    const item = JSON.parse(readFileSync(join(dir, 'window.json'), 'utf8'))
    if (valid(item)) return item
  } catch {}
}
// At fractional scaling Windows can add several DIP to a frameless window at
// creation. Correct the measured error *before* showing it. Remember the intent
// if an exact size cannot be represented, so restarts never accumulate rounding.
const initial = new WeakMap()
export function fitWindow(win, { x, y, width, height, minWidth, minHeight }) {
  const target = { x, y, width, height }
  const requested = { ...target }
  const keys = ['x', 'y', 'width', 'height']
  for (let n = 0; n < 3; n++) {
    const measured = win.getNormalBounds()
    if (keys.every((k) => measured[k] === target[k])) break
    for (const k of keys) requested[k] += target[k] - measured[k]
    requested.width = Math.max(minWidth, requested.width)
    requested.height = Math.max(minHeight, requested.height)
    win.setBounds({ ...requested })
  }
  initial.set(win, { actual: win.getNormalBounds(), target })
}
export function saveWindow(dir, win) {
  if (!win || win.isDestroyed()) return
  try {
    const origin = initial.get(win)
    const measured = win.getNormalBounds()
    const value = (key) => (origin?.actual[key] === measured[key] ? origin.target[key] : measured[key])
    const [x, y, width, height] = ['x', 'y', 'width', 'height'].map(value)
    if (!valid({ x, y, width, height })) return
    const target = join(dir, 'window.json')
    writeFileSync(target + '.tmp', JSON.stringify({ x, y, width, height, maximized: win.isMaximized() }), {
      mode: 0o600,
    })
    renameSync(target + '.tmp', target)
  } catch {
    // A read-only profile must not prevent the app from exiting.
    console.warn('无法保存窗口布局')
  }
}

export function loadNotch(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'notch.json'), 'utf8')).enabled === true
  } catch (error) {
    if (error.code !== 'ENOENT') return false
  }
  try {
    return JSON.parse(readFileSync(join(dir, 'island.json'), 'utf8')).enabled === true
  } catch {
    return false
  }
}

export function saveNotch(dir, enabled) {
  try {
    const path = join(dir, 'notch.json')
    writeFileSync(path + '.tmp', JSON.stringify({ enabled: enabled === true }), { mode: 0o600 })
    renameSync(path + '.tmp', path)
    return true
  } catch {
    return false
  }
}
