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
          },
        },
      };
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/apply-migrations.ts'],
  },
});
