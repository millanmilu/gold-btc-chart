import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const backendHttp = process.env.VITE_BACKEND_URL || 'http://127.0.0.1:8001'
const backendWs = process.env.VITE_BACKEND_WS || 'ws://127.0.0.1:8001'

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.FRONTEND_PORT || 5174),
    proxy: {
      '/api': {
        target: backendHttp,
        changeOrigin: true,
      },
      '/ws': {
        target: backendWs,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks: {
          'charts-vendor': ['lightweight-charts'],
          'react-vendor': ['react', 'react-dom', 'zustand'],
          'ui-icons': ['lucide-react', 'react-hot-toast'],
        },
      },
    },
  },
})
