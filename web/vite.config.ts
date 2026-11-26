import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { appearanceKey, bootstrapAppearance, schemeQuery, themeIDs } from './src/appearance/theme.ts';

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'outpost-appearance-bootstrap',
      transformIndexHtml(html) {
        const key = JSON.stringify(appearanceKey);
        const media = JSON.stringify(schemeQuery);
        const palettes = JSON.stringify(themeIDs);
        const script = '(' + bootstrapAppearance.toString() + ')(document.documentElement,()=>localStorage.getItem(' +
          key + '),matchMedia(' + media + ').matches,' + palettes + ');';
        return html.replace('<!-- appearance-bootstrap -->', '<script>' + script + '</script>');
      },
    },
  ],
  build: {
    outDir: 'build',
    assetsInlineLimit: 0,
    license: { fileName: 'third-party-licenses.md' },
  },
  server: {
    proxy: {
      '/api': process.env.OUTPOST_DEV_BACKEND ?? 'http://127.0.0.1:8080',
    },
  },
});
