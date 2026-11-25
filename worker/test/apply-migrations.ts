import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

interface TestEnv {
  CONTROL_DB: D1Database;
  TEST_CONTROL_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
}

const testEnv = env as unknown as TestEnv;
await applyD1Migrations(testEnv.CONTROL_DB, testEnv.TEST_CONTROL_MIGRATIONS);
