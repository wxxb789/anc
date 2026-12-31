/** The generated reading-components site, shared by the suites that read it (built once per run). */

import type { BuildRequest } from './build-cache.ts';
import { PNG_UNICODE } from './media.ts';

const COMPONENTS = [
  '# Components',
  '',
  '> [!note]- Collapsed note',
  '> Hidden body text.',
  '>',
  '> - nested item',
  '',
  '> [!tip]+ Expanded tip',
  '> Visible body text.',
  '',
  '![A local diagram](assets/diagram.png "Diagram caption")',
  '',
  '![Hosted image](https://cdn.example.test/_assets/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd-pic.webp "Hosted caption")',
  '',
  'Inline ![inline](assets/diagram.png) image.',
  '',
  '[![linked](assets/diagram.png)](https://example.test/)',
  '',
  '![](assets/diagram.png)',
  '',
  '```csv',
  'name,qty,note',
  'Beta,10,second',
  'Alpha,2,first',
  'Gamma,30,third',
  '```',
  '',
  '```timeline',
  '- date: 2024-01-01',
  '  title: Founded',
  '  description: The first note.',
  '  tag: milestone',
  '- 2024-02: Launched',
  '```',
  '',
  '```math title="Euler" label="(1)"',
  'e^{i\\pi}+1=0',
  '```',
  '',
  '```chem',
  '2H2 + O2 -> 2H2O',
  '```',
  '',
].join('\n');

const SECTIONS = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];

const GUIDE = [
  '# Guide',
  '',
  ...SECTIONS.flatMap((name) => [`## ${name}`, '', ...Array<string>(12).fill('Prose that makes this section taller.\n')]),
  '```sh',
  'echo "copy me"',
  '```',
  '',
].join('\n');

const FILES: Record<string, string> = {
  'guide.md': GUIDE,
  'components.md': COMPONENTS,
  'plain.md': '# Plain\n\nOnly prose here, no components.\n',
  'gfm-table.md': '# GFM table\n\n| **key** | `value` |\n| :--- | ---: |\n| b | 2 |\n| a | 1 |\n',
  'header-only.md': '# Header only\n\n| key | value |\n| --- | --- |\n',
  'zh.md': [
    '---',
    'language: zh-CN',
    '---',
    '',
    '# 中文组件',
    '',
    '> [!warning]-',
    '> 正文。',
    '',
    '```csv',
    'name,qty',
    '甲,1',
    '乙,2',
    '```',
    '',
    '```math title="欧拉" label="(1)"',
    'e^{i\\pi}+1=0',
    '```',
    '',
    '![本地图](assets/diagram.png "图注")',
    '',
  ].join('\n'),
};

/** Its publisher default is `songban`, which the no-script theme gate reads. */
export const COMPONENTS_SITE: BuildRequest = {
  files: FILES,
  media: { 'assets/diagram.png': PNG_UNICODE },
  config: 'title: Component Probe\ntheme: songban\n',
};
