import { defineConfig } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { nitro } from 'nitro/vite'

export default defineConfig(({ command }) => ({
  cacheDir: command === 'serve' ? 'node_modules/.vite-workspace' : 'node_modules/.vite-build',
  resolve: {
    tsconfigPaths: true,
    dedupe: ['react', 'react-dom'],
  },
  optimizeDeps: {
    // Keep lazy routes on the same optimized React graph as the app shell.
    include: [
      '@base-ui/react/button',
      '@base-ui/react/dialog',
      '@base-ui/react/input',
      '@base-ui/react/progress',
      '@base-ui/react/select',
      'class-variance-authority',
      'cn',
      'lucide-react',
      'react-markdown',
      'sonner',
    ],
  },
  plugins: [nitro(), tailwindcss(), tanstackStart(), viteReact()],
}))
