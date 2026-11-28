import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const target = process.env.API_TARGET || 'http://127.0.0.1:8080'
export default defineConfig({
  plugins: [react(), tailwindcss()],
  worker: { format: 'es' },
  server: {
    proxy: {
      '/api': { target, changeOrigin: false },
      '/ws': { target, changeOrigin: false, ws: true },
    },
  },
})
