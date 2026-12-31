/**
 * Vitest `globalSetup`: the run's warm CLI pool. `ANC_TEST_COLD=1` leaves it
 * off, so every invocation spawns the binary (for diagnosis and comparison).
 */

import { createWarmPool, serveWarmPool, WARM_SOCKET_VARIABLE } from './warm-cli.ts';

export async function setup(): Promise<() => void> {
  if (process.env['ANC_TEST_COLD'] === '1') return () => {};
  const pool = createWarmPool();
  const { address, server } = await serveWarmPool(pool);
  // Workers are spawned after global setup and inherit this.
  process.env[WARM_SOCKET_VARIABLE] = address;
  return () => {
    server.close();
    pool.close();
  };
}
