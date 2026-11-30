import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  // The native shell loads the build from its own origin root, and a deep link there is a hash
  // route, so assets must be relative. A web host serves from the domain root.
  base: mode === 'capacitor' ? './' : '/',
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  build: { outDir: 'dist', sourcemap: false },
  server: { host: '0.0.0.0', allowedHosts: ['.prod-runtime.all-hands.dev', 'localhost'] },
  preview: { host: '0.0.0.0', allowedHosts: ['.prod-runtime.all-hands.dev', 'localhost'] },
}));
