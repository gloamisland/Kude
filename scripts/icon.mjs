import { chromium } from 'playwright-core'
import { readFile, writeFile } from 'node:fs/promises'
import { angles, stroke, weight } from '../ui/brand.mjs'

function mark(size) {
  const paths = angles.map((angle) => `<path d="${stroke}" transform="rotate(${angle} 50 50)" />`)
  return `<g fill="none" stroke="currentColor" stroke-width="${weight(size)}" stroke-linecap="round" stroke-linejoin="round">
  ${paths.join('\n  ')}
</g>`
}

// The two island shells run without React and cannot load external images.
async function embed(file, selector, size) {
  const html = await readFile(file, 'utf8')
  const slot = html.match(selector)
  if (!slot) throw Error('Missing mark in ' + file)
  const [, indent, opening, closing] = slot
  const eol = html.includes('\r\n') ? '\r\n' : '\n'
  const lines = mark(size).split('\n').map((line) => indent + '  ' + line)
  const replacement = [indent + opening, ...lines, indent + closing].join(eol)
  if (slot[0] !== replacement) await writeFile(file, html.replace(selector, replacement))
}

function tile(size, badge = false) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 128 128" color="#fff">
  <rect width="128" height="128" rx="28" fill="#111113" />
  <g transform="translate(10 10) scale(1.08)">
    ${mark(size).replaceAll('\n', '\n    ')}
  </g>
  ${badge ? '<circle cx="105" cy="23" r="19" fill="#f2b45c" stroke="#111113" stroke-width="6"/>' : ''}
</svg>`.replace('\n  \n', '\n')
}

// Windows can select a native-resolution PNG for each shell scale.
function ico(images) {
  const header = Buffer.alloc(6 + 16 * images.size)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.size, 4)
  let offset = header.length
  let pos = 6
  for (const [size, bytes] of images) {
    header[pos] = header[pos + 1] = size === 256 ? 0 : size
    header.writeUInt16LE(1, pos + 4)
    header.writeUInt16LE(32, pos + 6)
    header.writeUInt32LE(bytes.length, pos + 8)
    header.writeUInt32LE(offset, pos + 12)
    pos += 16
    offset += bytes.length
  }
  return Buffer.concat([header, ...images.values()])
}

const browser = await chromium.launch({ channel: process.env.WORKSPACE_BROWSER || 'msedge', headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 256, height: 256 } })
  async function render(size, svg) {
    await page.setContent(`<style>body{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>` + svg)
    return page.screenshot({ clip: { x: 0, y: 0, width: size, height: size }, omitBackground: true })
  }
  const images = new Map()
  for (const size of [16, 20, 24, 32, 40, 48, 64, 128, 256]) images.set(size, await render(size, tile(size)))
  await writeFile('src-tauri/icons/icon.ico', ico(images))
  await writeFile('src-tauri/icons/icon.png', images.get(256))
  await writeFile('desktop/icon.png', images.get(256))
  await writeFile('desktop/tray.png', await render(64, tile(16)))
  await writeFile('desktop/attention.png', await render(64, tile(16, true)))
  const mask = `<svg viewBox="0 0 100 100" color="white">${mark(16)}</svg>`
  await writeFile('src-tauri/icons/compact.png', await render(64, mask))
  await writeFile('website/assets/mark.svg', tile(16) + '\n')
  await embed('website/index.html', /^( *)(<symbol id="mark"[^>]*>)[^]*?(<\/symbol>)/m, 32)
  for (const file of ['src-tauri/island/index.html', 'desktop/island.html']) {
    await embed(file, /^( *)(<svg class="brand mark"[^>]*>)[^]*?(<\/svg>)/m, 16)
  }
} finally {
  await browser.close()
}
