import {defineConfig} from 'vite'
import visualAuthoring from '@bilimusic/plugin-tools/vite'

export default defineConfig({
  plugins: [visualAuthoring({sourceDir: 'src'})],
  build: {
    outDir: '.bilimusic/vite',
    emptyOutDir: true,
    lib: {entry: 'src/preview.ts', formats: ['es'], fileName: 'preview'}
  }
})
