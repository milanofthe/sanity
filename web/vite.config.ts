import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';

const WEB_ONLY_PUBLIC_ENTRIES = ['demo', 'fixture', 'fixture-self', 'fixture-pdf', 'og.png'];

function webOnlyPayloads() {
  return {
    name: 'sanity-web-only-payloads',
    closeBundle() {
      // Tauri sets it for the commands it runs: https://v2.tauri.app/reference/environment-variables/
      if (!process.env.TAURI_ENV_PLATFORM) return;
      for (const name of WEB_ONLY_PUBLIC_ENTRIES) rmSync(`dist/${name}`, { recursive: true, force: true });
    },
  };
}

const BEACON = {
  src: 'https://whatsmytraffic.com/beacon.js',
  websiteId: '97ec12ef-2519-4994-a39d-4075fc3a617d',
};

function webBeacon() {
  return {
    name: 'sanity-web-beacon',
    apply: 'build' as const,
    transformIndexHtml() {
      if (process.env.TAURI_ENV_PLATFORM) return [];
      return [
        {
          tag: 'script',
          attrs: { defer: true, src: BEACON.src, 'data-website-id': BEACON.websiteId },
          injectTo: 'body' as const,
        },
      ];
    },
  };
}

export default defineConfig({
  plugins: [svelte(), webOnlyPayloads(), webBeacon()],
  resolve: {
    alias: {
      $lib: fileURLToPath(new URL('./src/lib', import.meta.url)),
    },
  },
  server: { port: 5183, strictPort: true },
  build: { target: 'esnext', outDir: 'dist' },
  clearScreen: false,
});
