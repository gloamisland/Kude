// Reuse the actual homepage typography, headline and line art at the GitHub share ratio.
import { chromium } from 'playwright-core'
import { stat } from 'node:fs/promises'
const browser = await chromium.launch({
  headless: true,
  channel: process.env.WORKSPACE_BROWSER || 'msedge',
  args: ['--disable-lcd-text'],
})
try {
  for (const en of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 640 }, reducedMotion: 'reduce' })
    await page.goto(new URL(en ? '../website/en.html' : '../website/index.html', import.meta.url).href)
    await page.locator('.wires .rail').first().waitFor({ state: 'attached' })
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.fonts.ready)
    // Capture the same diagram as the homepage, with breathing room for the README.
    await page.addStyleTag({
      content: '.network{background:var(--bg);padding:28px 36px;max-width:1112px}',
    })
    await page
      .locator('.network')
      .screenshot({
        path: en ? 'website/assets/flow-en.png' : 'website/assets/flow.png',
        animations: 'disabled',
      })
    await page.evaluate(() => {
      const one = (q) => document.querySelector(q)
      const frame = document.createElement('main')
      frame.append(one('.brand'), one('h1'), one('.pitch p'), one('.network'))
      document.body.replaceChildren(one('.defs'), frame)
    })
    await page.addStyleTag({
      content:
        'body{width:1280px;height:640px;overflow:hidden} main{display:flex;flex-direction:column;align-items:center;padding-top:24px}.brand{font-size:32px}.brand svg{width:38px;height:38px}h1{margin:16px 0 10px;font-size:68px}html:lang(en) h1{font-size:54px}main>p{font-size:19px;line-height:1.65;color:var(--muted);text-align:center}.network{width:1080px;margin:4px auto 0;padding-block:12px}',
    })
    await page.evaluate(() => Promise.all(Array.from(document.images, (i) => i.decode())))
    const output = en ? 'website/assets/social-en.png' : 'website/assets/social.png'
    await page.screenshot({ path: output, animations: 'disabled' })
    const bytes = (await stat(output)).size
    if (bytes > 1000000) throw Error('Social preview exceeds 1 MB')
    console.log(output, bytes + ' bytes')
    await page.close()
  }
} finally {
  await browser.close()
}
