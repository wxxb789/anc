/**
 * Test-only process instrumentation: append to `ANC_WRITE_TRACE` the path of
 * every directory created, file written, and rename made through `node:fs`.
 *
 * Loaded with `node --import` into a child running `bin/anc.mjs`.
 */

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const trace = process.env['ANC_WRITE_TRACE'];
// Unpatched, and `writeSync` is not among the wrapped writers, so recording
// cannot re-enter the recorder.
const log = trace === undefined ? undefined : fs.openSync(trace, 'a');

/** Each function and the position of the path it writes. */
const WRITERS = { mkdir: 0, writeFile: 0, appendFile: 0, copyFile: 1, cp: 1, rename: 1 };

for (const [name, position] of Object.entries(WRITERS)) {
  for (const [host, member] of [
    [fs, name],
    [fs, `${name}Sync`],
    [fs.promises, name],
  ]) {
    const real = host[member];
    host[member] = (...args) => {
      const target = args[position];
      if (log !== undefined && typeof target !== 'number') {
        const path = target instanceof URL ? fileURLToPath(target) : String(target);
        fs.writeSync(log, `${resolve(path)}\n`);
      }
      return real(...args);
    };
  }
}
syncBuiltinESMExports();
