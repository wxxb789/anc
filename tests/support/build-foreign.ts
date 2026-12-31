/**
 * The corpora of "a stranger's repository" that several gates only read, so one
 * run builds each of them once (`build-cache.ts`).
 *
 * Deliberately not this repository's fixture: a gate asserting "our name is
 * absent" over our own corpus would measure a corpus with every reason to be
 * clean.
 */

import type { BuildRequest } from './build-cache.ts';

export const FOREIGN_NOTES: Readonly<Record<string, string>> = {
  'alpha.md': '# Alpha\n\nThe first note, which links to [[beta]].\n',
  'beta.md': '# Beta\n\nThe second note.\n',
};

export const UNCONFIGURED_SITE: BuildRequest = { files: FOREIGN_NOTES };

export const CONFIGURED_TITLE = 'Foundry Field Notes';
export const CONFIGURED_ORIGIN = 'https://notes.example.org/';
/** A token only the excluded note's body carries. */
export const EXCLUDED_TOKEN = 'zzqexcludedleak';

export const CONFIGURED_SITE: BuildRequest = {
  files: { ...FOREIGN_NOTES, 'drafts/secret.md': `# Secret\n\n${EXCLUDED_TOKEN} here.\n` },
  config:
    `title: ${JSON.stringify(CONFIGURED_TITLE)}\norigin: ${JSON.stringify(CONFIGURED_ORIGIN)}\n` +
    'exclude:\n  - "drafts/**"\n',
};
