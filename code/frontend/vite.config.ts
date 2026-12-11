import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const backendPort = process.env.OVNC_BACKEND_PORT || '59500';
const backendToken = process.env.OVNC_BACKEND_TOKEN || '';
const backendTarget = `http://127.0.0.1:${backendPort}`;

/** 构建产物（file:// 加载）注入 CSP；dev 模式不注入 */
function injectCsp(): Plugin {
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src blob:",
    "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*",
  ].join('; ');
  return {
    name: 'ovnc-inject-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<head>',
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
      );
    },
  };
}

/** 在 http 请求与 WebSocket 升级请求上注入后端鉴权头 */
function proxyConfig() {
  return {
    '/api': {
      target: backendTarget,
      changeOrigin: true,
      configure(proxy: { on(ev: string, cb: (...args: unknown[]) => void): void }) {
        proxy.on('proxyReq', (proxyReq: { setHeader(k: string, v: string): void }) => {
          proxyReq.setHeader('X-App-Token', backendToken);
        });
        proxy.on('proxyReqWs', (proxyReq: { setHeader(k: string, v: string): void }) => {
          proxyReq.setHeader('X-App-Token', backendToken);
        });
      },
    },
    '/ws': {
      target: backendTarget,
      ws: true,
      changeOrigin: true,
      configure(proxy: { on(ev: string, cb: (...args: unknown[]) => void): void }) {
        proxy.on('proxyReq', (proxyReq: { setHeader(k: string, v: string): void }) => {
          proxyReq.setHeader('X-App-Token', backendToken);
        });
        proxy.on('proxyReqWs', (proxyReq: { setHeader(k: string, v: string): void }) => {
          proxyReq.setHeader('X-App-Token', backendToken);
        });
      },
    },
  };
}

export default defineConfig({
  root: here,
  base: './',
  plugins: [vue(), injectCsp()],
  resolve: {
    alias: {
      '@': resolve(here, 'src'),
      '@shared': resolve(here, '../shared'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: proxyConfig(),
  },
  build: {
    outDir: '../dist/renderer',
    emptyOutDir: true,
  },
});
