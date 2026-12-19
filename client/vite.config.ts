import react from '@vitejs/plugin-react'
import { createHash } from 'node:crypto'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    {
      name: 'offline-assets',
      apply: 'build',
      generateBundle(_options, bundle) {
        const assets = Object.keys(bundle).filter(file => file.startsWith('assets/')).sort();
        const version = createHash('sha256').update(assets.join('\n')).digest('hex').slice(0, 16);
        this.emitFile({
          type: 'asset',
          fileName: 'offline-assets.js',
          source: `self.SKOOLOFFLINE = ${JSON.stringify({ version, assets: assets.map(file => '/' + file) })};`
        });
      }
    }
  ],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true
      }
    }
  },
  preview: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:5000',
        changeOrigin: true
      }
    }
  }
})
