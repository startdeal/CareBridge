import dotenv from 'dotenv';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

const file = dotenv.config({ quiet: true }).parsed ?? {};
const url = process.env.TEST_DATABASE_URL || file.TEST_DATABASE_URL || '';
// The tests erase their database, so it must clearly be a disposable one.
if (!/_test(\?|$)/.test(url)) throw new Error('TEST_DATABASE_URL must point to a database whose name ends in "_test".');

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: 'tests/setup.ts',
    fileParallelism: false,
    testTimeout: 30_000,
    env: { NODE_ENV: 'test', DATABASE_URL: url, APP_ORIGIN: 'http://localhost:5180', UPLOAD_DIR: path.join(os.tmpdir(), 'sscc-test-uploads'), ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') },
  },
});
