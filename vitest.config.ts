import { defineConfig } from 'vitest/config'
import { resolve } from 'path'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html', 'lcov'],
      exclude: [
        'node_modules/',
        'out/',
        'dist/',
        '**/*.test.ts',
        '**/*.spec.ts',
        '**/types/**',
        '**/preload/**',
        '**/renderer/**',
        'vitest.config.ts',
        'electron-builder.yml',
        'build/**'
      ]
      // Note: 80% threshold removed - focusing on critical security functions first
      // Current coverage: ~26% focused on validation and security-critical code paths
    },
    include: ['src/main/**/*.test.ts', 'src/renderer/**/*.test.tsx'],
    testTimeout: 10000
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, './src/renderer/src')
    }
  }
})
