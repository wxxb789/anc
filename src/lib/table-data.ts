/**
 * RFC 4180 delimiter-separated data for build-time tables.
 *
 * ` ```csv ` and ` ```tsv ` fences are read as ordinary fenced blocks by every
 * other Markdown reader — GitHub, Obsidian, and a plain text editor all show
 * the delimited source — so the table is an enhancement of readable text, never
 * a replacement for it. Detection is by fence language alone; the fence's
 * metadata string is not consulted.
 *
 * The parser is strict where strictness preserves the author's data: a quoted
 * field may hold the delimiter, `""` or a newline, an unterminated quote fails
 * the build instead of truncating the table, and nothing after a closing quote
 * but a delimiter or a line break is accepted. Ragged rows are padded to the
 * widest row so the rendered table has one rectangle of cells, and the first
 * row is the header. Cells are text: every value reaches the sanitizer as a
 * text node, so markup inside a cell is displayed, never executed.
 */

import type { HastNode } from 'satteri';

type ElementNode = Extract<HastNode, { type: 'element' }>;
type TextNode = Extract<HastNode, { type: 'text' }>;

/** A malformed delimited block, with the row and column it was detected at. */
export class TableDataError extends Error {
  readonly row: number;
  readonly column: number;

  constructor(reason: string, row: number, column: number) {
    super(`table data rejected: ${reason} (row ${row + 1}, column ${column + 1})`);
    this.name = 'TableDataError';
    this.row = row;
    this.column = column;
  }
}

/** One parsed table: a header row and zero or more body rows, all rectangular. */
export interface DelimitedTable {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly columns: number;
}

/**
 * Parse one delimited block, or return `undefined` for a block carrying no
 * content. A writer who leaves a fence empty gets the ordinary code block back
 * rather than an empty table with no header.
 */
export function parseDelimitedTable(
  source: string,
  delimiter: ',' | '\t',
): DelimitedTable | undefined {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (text.trim() === '') return undefined;

  const rows: string[][] = [[]];
  let field = '';
  let afterQuote = false;
  let inQuotes = false;
  let row = 0;
  let column = 0;
  let index = 0;

  const endField = (): void => {
    rows[row]!.push(field);
    field = '';
    afterQuote = false;
    column += 1;
  };

  while (index < text.length) {
    const character = text[index]!;
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        afterQuote = true;
        index += 1;
        continue;
      }
      field += character;
      index += 1;
      continue;
    }

    if (afterQuote && character !== delimiter && character !== '\n') {
      throw new TableDataError('a closing quote must be followed by a delimiter or a line break', row, column);
    }
    if (character === '"' && field === '' && !afterQuote) {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (character === delimiter) {
      endField();
      index += 1;
      continue;
    }
    if (character === '\n') {
      endField();
      row += 1;
      column = 0;
      rows.push([]);
      index += 1;
      continue;
    }
    field += character;
    index += 1;
  }

  if (inQuotes) throw new TableDataError('the quoted field is never closed', row, column);
  endField();

  const last = rows.at(-1);
  if (last !== undefined && last.length === 1 && last[0] === '') rows.pop();
  if (rows.length === 0) return undefined;

  const columns = rows.reduce((widest, cells) => Math.max(widest, cells.length), 0);
  if (columns === 0) return undefined;
  const normalized = rows.map((cells) => {
    const padded = [...cells];
    while (padded.length < columns) padded.push('');
    return padded;
  });

  return {
    header: normalized[0]!,
    rows: normalized.slice(1),
    columns,
  };
}

function cellText(value: string): TextNode {
  return { type: 'text', value };
}

function rowNode(cells: readonly string[], header: boolean): ElementNode {
  return {
    type: 'element',
    tagName: 'tr',
    properties: {},
    children: cells.map((value) => ({
      type: 'element',
      tagName: header ? 'th' : 'td',
      properties: header ? { scope: 'col' } : {},
      children: [cellText(value)],
    })),
  };
}

/** The semantic table for one parsed block; `tablePlugin` owns its scroll wrapper. */
export function delimitedTableNode(table: DelimitedTable): ElementNode {
  const children: ElementNode[] = [
    {
      type: 'element',
      tagName: 'thead',
      properties: {},
      children: [rowNode(table.header, true)],
    },
  ];
  if (table.rows.length > 0) {
    children.push({
      type: 'element',
      tagName: 'tbody',
      properties: {},
      children: table.rows.map((cells) => rowNode(cells, false)),
    });
  }
  return {
    type: 'element',
    tagName: 'table',
    properties: {},
    children,
  };
}
