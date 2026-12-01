import { spawnSync } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Installed beside the two engines. The existing service keeps its original account and arguments.
const session = new URL('./status/milano-20261130.active', import.meta.url);
if (process.argv[2] === 'run' && existsSync(session)) {
  const worker = fileURLToPath(new URL('./worker-milano-drain.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [worker, 'drain', ...process.argv.slice(3)], {
    windowsHide: true,
    stdio: 'inherit'
  });
  // Only an explicit end-of-queue reply switches engines. Shutdown or loss of connection
  // leaves the session available for the existing service's next start.
  if (run.status !== 42) process.exit(run.status ?? 1);
  unlinkSync(session);
}
await import('./worker-normal.mjs');
