// Only invoked at compile time. No module loader or writable script path at runtime.
import { rolldown } from 'rolldown'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
for (const part of ['policy', 'driver-policy']) {
  const bundle = await rolldown({
    input: 'gateway/' + part + '.mjs',
    platform: 'neutral',
    treeshake: true,
    plugins: [
      {
        name: 'desktop-host',
        resolveId(id) {
          if (id.startsWith('node:') || id === 'ws') return resolve('gateway/capabilities.mjs')
        },
        transform(source, id) {
          if (!id.endsWith('.mjs')) return
          // Fix the module set and embed shared statements at compile time.
          return source
            .replace(/readFileSync\(new URL\('\.\/([\w-]+\.sql)', import\.meta\.url\), 'utf8'\)/g, (_, f) =>
              JSON.stringify(readFileSync('gateway/' + f, 'utf8')),
            )
            .replace("import('electron')", "Promise.reject(Error('unsupported'))")
            .replaceAll('import.meta.url', '"file:///gateway/index.mjs"')
            .replace("import('./demo.mjs')", "Promise.reject(Error('请创建或加入项目'))")
            .replace(
              'import(new URL(p.module, "file:///gateway/index.mjs"))',
              "(p.id==='codex'?import('../plugins/kude/codex/driver.mjs'):import('../plugins/kude/claude/driver.mjs'))",
            )
        },
      },
    ],
  })
  try {
    await bundle.write({
      file: process.argv[2].replace(/policy\.js$/, part + '.js'),
      format: 'iife',
      codeSplitting: false,
    })
  } finally {
    await bundle.close()
  }
}
