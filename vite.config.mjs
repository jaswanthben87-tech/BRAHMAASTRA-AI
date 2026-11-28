import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';

function writeRuntimeApiConfig() {
  return {
    name: 'write-runtime-api-config',
    closeBundle() {
      const apiUrl = (process.env.VITE_API_URL || '').trim().replace(/\/+$/, '');
      const outFile = path.resolve(__dirname, 'dist', 'api-config.json');
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify({ apiUrl }, null, 2));
    },
  };
}

export default defineConfig({
  plugins: [react(), writeRuntimeApiConfig()],
  // Relative asset URLs are required when Electron loads dist/index.html over file://.
  base: './',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
