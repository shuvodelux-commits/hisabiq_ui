import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

const workerDir = path.dirname(fileURLToPath(import.meta.url));
const migrationsPath = path.join(workerDir, 'src/control/migrations');

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(migrationsPath);
      return {
        wrangler: {
          configPath: path.resolve(workerDir, '../wrangler.jsonc'),
        },
        miniflare: {
          bindings: {
            TEST_CONTROL_MIGRATIONS: migrations,
            JWT_SECRET: 'test-only-hisabiq-jwt-secret-min-32-bytes-length-2026',
            SAAS_BOOTSTRAP_SECRET: 'test-only-saas-bootstrap-secret-min-32-bytes-2026',
            PBKDF2_ITERATIONS: '10001',
          },
        },
      };
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/apply-migrations.ts'],
    coverage: {
      provider: 'istanbul',
      include: ['src/**/*.ts'],
      reporter: ['text', 'text-summary', 'json-summary'],
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 95,
        lines: 90,
      },
    },
  },
});
