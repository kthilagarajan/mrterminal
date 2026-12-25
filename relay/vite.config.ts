import { defineConfig } from 'vite'

// The phone page, built into public/ where wrangler serves it from.
export default defineConfig({
  root: 'web',
  publicDir: 'public',
  build: { outDir: '../public', emptyOutDir: true, target: 'safari16' }
})
