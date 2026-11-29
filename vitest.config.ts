import { defineConfig } from 'vitest/config';
import ts from 'typescript';

const databaseUrl =
  process.env.DAJA_TEST_DATABASE_URL ??
  'postgres://daja_app:daja_app_password@localhost:5432/daja_platform';
const redisUrl = process.env.DAJA_TEST_REDIS_URL ?? 'redis://localhost:6379';

export default defineConfig({
  plugins: [
    {
      name: 'daja-nest-metadata',
      enforce: 'pre',
      transform(source, id) {
        const path = id.replaceAll('\\', '/');
        if (!path.includes('/apps/api/src/') || !path.endsWith('.ts')) return;
        const result = ts.transpileModule(source, {
          fileName: path,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            sourceMap: true
          }
        });
        return { code: result.outputText, map: result.sourceMapText ?? null };
      }
    }
  ],
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: [
            'packages/**/*.unit.test.ts',
            'apps/**/*.unit.test.ts',
            'scripts/**/*.unit.test.ts'
          ],
          environment: 'node',
          env: {
            NODE_ENV: 'test',
            PORT: '3000',
            DATABASE_URL: databaseUrl,
            REDIS_URL: redisUrl,
            API_PUBLIC_BASE_URL: 'http://localhost:3000',
            CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
            PUBLIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000101',
            R2_ENDPOINT: 'http://localhost:9000',
            JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-chars',
            JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-chars',
            TRUSTED_IDENTITY_HEADERS: 'true',
            LOG_LEVEL: 'silent'
          }
        }
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['packages/**/*.integration.test.ts', 'apps/**/*.integration.test.ts'],
          environment: 'node',
          fileParallelism: false,
          env: {
            NODE_ENV: 'test',
            PORT: '3000',
            DATABASE_URL: databaseUrl,
            REDIS_URL: redisUrl,
            API_PUBLIC_BASE_URL: 'http://localhost:3000',
            CORS_ALLOWED_ORIGINS: 'http://localhost:3000',
            PUBLIC_ORGANIZATION_ID: '00000000-0000-4000-8000-000000000101',
            R2_ENDPOINT: 'http://localhost:9000',
            JWT_ACCESS_SECRET: 'test-access-secret-with-at-least-32-chars',
            JWT_REFRESH_SECRET: 'test-refresh-secret-with-at-least-32-chars',
            TRUSTED_IDENTITY_HEADERS: 'true',
            LOG_LEVEL: 'silent'
          },
          testTimeout: 30000,
          hookTimeout: 30000
        }
      }
    ]
  }
});
