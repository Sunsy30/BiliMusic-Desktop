import {fileURLToPath} from 'node:url'
import {defineConfig} from 'vitest/config'

// Unit tests import app modules directly; mirror the application Vite defines
// and standard-adapter alias so tests do not depend on build-only state.
export default defineConfig({
  resolve: {
    alias: [{find: /^\.\/uiAdapter$/, replacement: fileURLToPath(new URL('./src/shared/uiStandard.ts', import.meta.url))}]
  },
  define: {
    'import.meta.env.VITE_BILIMUSIC_EDITION': JSON.stringify('standard'),
    'import.meta.env.VITE_BILIMUSIC_EXTERNAL_PLUGINS': JSON.stringify('1'),
    __BILIMUSIC_BUILD_NUMBER__: 1
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    pool: 'forks',
    maxWorkers: 3,
    retry: 0,
    setupFiles: ['./scripts/test-guard.mjs'],
    restoreMocks: true
  }
})
