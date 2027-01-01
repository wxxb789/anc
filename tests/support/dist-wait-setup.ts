/**
 * Vitest setup file: under the runner, hold a dist-reading test file until the
 * build beside it has passed (`.harness/lib/dist-signal.ts`).
 *
 * A setup file rather than a hook, because it finishes before the test file is
 * imported: some of these files read `dist/` or the build's staged snapshot at
 * module scope. It also sits outside every test and hook timeout.
 */

import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

import { awaitDist, distGate } from '../../.harness/lib/dist-signal.ts';

const gate = distGate(process.env);
if (gate !== undefined) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const file = relative(root, expect.getState().testPath!).replaceAll('\\', '/');
  if (gate.files.includes(file)) await awaitDist(gate.signal);
}
