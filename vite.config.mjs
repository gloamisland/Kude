import { defineConfig } from 'vite'
export default defineConfig({
  root: 'ui',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2022',
    // Keep the entry and its statically preloaded runtime independently
    // parseable. LAN packages only include assets linked from index.html.
    rolldownOptions: {
      output: { codeSplitting: { groups: [{ name: 'runtime', test: /node_modules/ }] } },
    },
  },
})
