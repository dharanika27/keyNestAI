/// <reference types="vitest/config" />
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8765',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    // Real Argon2id (memory-hard, intentionally slow) runs in many test files at once across
    // parallel workers; the 5s default intermittently expired under that load. This only
    // widens the time allowed, never weakens an assertion.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    setupFiles: ['./src/test/setup.ts'],
    globals: false,
    server: {
      deps: {
        // Without this, externalized node_modules packages (libsodium,
        // idb, fake-indexeddb) run via Node's native loader in a separate
        // realm from the jsdom window the test file executes in. Typed
        // arrays (Uint8Array) constructed in one realm then fail
        // `instanceof`/strict-type checks performed by code in the other
        // — observed as libsodium rejecting valid AAD bytes with
        // "unsupported input type for additional_data", and IndexedDB
        // round-trips failing `toEqual` despite identical byte content.
        // Inlining forces every dependency through Vite's own transform
        // so everything shares jsdom's realm. This is a test-environment
        // accommodation only — a real browser has no such split.
        inline: true,
      },
    },
  },
})
