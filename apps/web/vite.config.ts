import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // ブラウザからは同じ出自に見えるので、Host に CORS を足さない
    proxy: {
      '/api': {
        target: process.env['KURUMI_HOST_URL'] ?? 'http://127.0.0.1:7420',
        changeOrigin: true,
      },
    },
  },
})
