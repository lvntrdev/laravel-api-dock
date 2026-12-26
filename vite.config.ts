import { fileURLToPath, URL } from 'node:url'

import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './',
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./resources/js', import.meta.url)),
    },
  },
  css: {
    postcss: {
      plugins: [
        {
          // The panel page inlines this CSS, so a font URL would have nothing to resolve
          // against. Keep only the woff2 source of each @font-face; the build embeds it.
          postcssPlugin: 'api-dock-woff2-only',
          Once(root) {
            root.walkAtRules('font-face', (rule) => {
              rule.walkDecls('src', (declaration) => {
                const woff2 = declaration.value
                  .split(',')
                  .find((source) => source.includes('.woff2'))

                if (woff2) {
                  declaration.value = woff2.trim()
                } else {
                  declaration.remove()
                }
              })
            })
          },
        },
      ],
    },
  },
  build: {
    outDir: 'resources/dist',
    emptyOutDir: true,
    cssCodeSplit: false,
    assetsInlineLimit: (file) => file.endsWith('.woff2'),
    rollupOptions: {
      input: fileURLToPath(new URL('./resources/js/main.ts', import.meta.url)),
      output: {
        entryFileNames: 'api-dock.js',
        chunkFileNames: 'api-dock-[name].js',
        assetFileNames: (assetInfo) =>
          assetInfo.names?.some((name) => name.endsWith('.css'))
            ? 'api-dock.css'
            : 'api-dock-[name][extname]',
        inlineDynamicImports: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
  },
})
