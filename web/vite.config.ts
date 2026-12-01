import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { appearanceKey, bootstrapAppearance, schemeQuery, themeIDs } from './src/appearance/theme.ts';

function pdfResources(): Plugin {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('pdfjs-dist/package.json');
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
  const base = `assets/pdfjs-${version}/`;
  const directories = ['cmaps', 'standard_fonts', 'iccs', 'wasm'];
  const files = new Map<string, string>();
  for (const directory of directories) {
    const dir = join(dirname(manifest), directory);
    for (const name of readdirSync(dir)) {
      // Keep upstream notices with each resource. Helvetica uses Chromium's
      // system fallback in place of the legacy GPL Liberation font bundle.
      if (name.startsWith('Liberation') || name === 'LICENSE_LIBERATION' || /quickjs/i.test(name)) continue;
      files.set(`${base}${directory}/${name}`, join(dir, name));
    }
  }
  return {
    name: 'outpost-pdf-resources',
    config: () => ({ define: { __PDF_RESOURCE_BASE__: JSON.stringify('/' + base) } }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asset = request.url?.slice(1) ?? '';
        const file = files.get(asset);
        if (!file) return next();
        response.setHeader('Content-Type', asset.endsWith('.wasm') ? 'application/wasm' :
          asset.endsWith('.js') ? 'text/javascript' : 'application/octet-stream');
        response.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of files) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(file) });
      }
    },
  };
}

const devBackend = process.env.OUTPOST_DEV_BACKEND ?? 'http://127.0.0.1:8080';
const devHost = process.env.OUTPOST_DEV_HOST ?? '';
const devHostName = /[a-z]/i.test(devHost) && devHost !== 'auto' && devHost !== 'localhost' ? devHost : '';
// `make dev` serves HTTPS with a certificate its runner keeps. Without these,
// `npm run dev` answers plain HTTP.
const devTLSCert = process.env.OUTPOST_DEV_TLS_CERT;
const devTLSKey = process.env.OUTPOST_DEV_TLS_KEY;
const backendPaths = ['/api', '/dav', '/.well-known/caldav', '/.well-known/carddav', '/healthz', '/readyz'];

// The backend behind Vite is plain HTTP on loopback. These headers tell it how
// each request reached Vite, so a page opened at any name the certificate
// covers passes the origin check. They are set here, never passed on from the
// browser, and a backend reads them only from a proxy it is told to trust
// (`OUTPOST_TRUSTED_PROXIES`, which `make dev` sets).
const forwardClient: ProxyOptions['configure'] = (proxy) => {
  proxy.on('proxyReq', (proxyReq, req) => {
    proxyReq.setHeader('X-Forwarded-Proto', devTLSCert && devTLSKey ? 'https' : 'http');
    proxyReq.removeHeader('X-Forwarded-Host');
    if (req.socket.remoteAddress) {
      proxyReq.setHeader('X-Forwarded-For', req.socket.remoteAddress);
    } else {
      proxyReq.removeHeader('X-Forwarded-For');
    }
  });
};

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    pdfResources(),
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
    https: devTLSCert && devTLSKey ? { cert: readFileSync(devTLSCert), key: readFileSync(devTLSKey) } : undefined,
    // Vite answers IP addresses and localhost by default. A dev address with a
    // name (`OUTPOST_DEV_HOST`, set by `make dev`) has to be allowed here.
    allowedHosts: devHostName ? [devHostName] : undefined,
    // Everything the Go server answers outside the SPA goes to the backend, so
    // CalDAV and CardDAV clients and health checks work at the dev address.
    // The Host header is passed on unchanged: the backend compares it with the
    // absolute URLs that CalDAV and CardDAV clients send.
    proxy: Object.fromEntries(
      backendPaths.map((path) => [path, { target: devBackend, changeOrigin: false, configure: forwardClient }]),
    ),
  },
});
