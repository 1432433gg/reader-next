import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'
import { themePresets } from './src/utils/readerThemes'
import pkg from './package.json'

export default defineConfig({
  plugins: [vue(), {
    // Inline the same reader backgrounds before any module or stylesheet can load.
    name: 'reader-startup-colors',
    transformIndexHtml(html) {
      const bodies = JSON.stringify(themePresets.map(theme => theme.body))
      return html.replace('/* reader-bodies */ []', bodies.replaceAll('<', '\\u003c'))
    },
  }],
  define: {
    __APP_VERSION__: JSON.stringify(`v${pkg.version}`),
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/reader3': {
        target: `http://127.0.0.1:${process.env.SERVER_PORT ?? '18080'}`,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'happy-dom',
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/src/utils/chinese.js')) {
            return 'chinese-convert'
          }
          if (id.includes('node_modules/vue') || id.includes('node_modules/pinia') || id.includes('node_modules/vue-router')) {
            return 'vendor-core'
          }
          if (id.includes('node_modules/axios')) {
            return 'vendor-http'
          }
          if (id.includes('node_modules')) {
            return 'vendor-misc'
          }
        },
      },
    },
  },
})
