/**
 * A vertical timeline from a fenced `timeline` block.
 *
 * The block body is a YAML sequence, which is the one syntax that is equally
 * readable as plain text, as a code block on GitHub, and as a code block in
 * Obsidian. Two item shapes are accepted:
 *
 *     - date: 2024-03
 *       title: Published the first note
 *       description: Optional prose.
 *       tag: milestone
 *
 *     - 2024-03: Published the first note
 *
 * The second is a one-key mapping, so it is both valid YAML and the shape an
 * author would type without knowing YAML. A structural mistake fails the build
 * and names the item index; an empty block returns `undefined`, and the caller
 * keeps it as an ordinary code block.
 *
 * Everything an item carries becomes a text node in a fixed element set, so a
 * `tag` or a `title` containing markup is displayed rather than interpreted.
 */

import type { HastNode } from 'satteri';
import { parse as parseYaml } from 'yaml';

type ElementNode = Extract<HastNode, { type: 'element' }>;

const STRUCTURED_KEYS: Readonly<Record<string, true>> = {
  date: true,
  title: true,
  description: true,
  body: true,
  tag: true,
  status: true,
};

/** A malformed timeline block, naming the item that could not be read. */
export class TimelineError extends Error {
  readonly index: number;

  constructor(reason: string, index: number) {
    super(`timeline rejected: item ${index + 1} ${reason}`);
    this.name = 'TimelineError';
    this.index = index;
  }
}

/** One rendered timeline entry. */
export interface TimelineEntry {
  readonly date: string;
  readonly title: string;
  readonly body?: string;
  readonly tag?: string;
}

function scalar(value: unknown, key: string, index: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  throw new TimelineError(`carries a non-scalar "${key}"`, index);
}

function structuredEntry(item: Record<string, unknown>, index: number): TimelineEntry {
  for (const key of Object.keys(item)) {
    if (STRUCTURED_KEYS[key] === undefined) {
      throw new TimelineError(`carries unknown field "${key}"`, index);
    }
  }
  const date = scalar(item['date'], 'date', index);
  const title = scalar(item['title'], 'title', index);
  if (date === undefined) throw new TimelineError('has no "date"', index);
  if (title === undefined) throw new TimelineError('has no "title"', index);
  if (item['description'] !== undefined && item['body'] !== undefined) {
    throw new TimelineError('uses both "description" and "body"; keep one', index);
  }
  if (item['tag'] !== undefined && item['status'] !== undefined) {
    throw new TimelineError('uses both "tag" and "status"; keep one', index);
  }
  const body =
    item['description'] === undefined
      ? scalar(item['body'], 'body', index)
      : scalar(item['description'], 'description', index);
  const tag =
    item['tag'] === undefined ? scalar(item['status'], 'status', index) : scalar(item['tag'], 'tag', index);
  return {
    date,
    title,
    ...(body === undefined ? {} : { body }),
    ...(tag === undefined ? {} : { tag }),
  };
}

function plainEntry(item: Record<string, unknown>, index: number): TimelineEntry {
  const keys = Object.keys(item);
  if (keys.length !== 1) {
    throw new TimelineError('is not a "date: title" pair or a structured item', index);
  }
  const date = keys[0]!;
  const title = scalar(item[date], date, index);
  if (date.trim() === '') throw new TimelineError('has an empty "date"', index);
  if (title === undefined) throw new TimelineError(`carries no title after "${date}"`, index);
  return { date, title };
}

/**
 * Read the block, or return `undefined` for a block with no content.
 *
 * YAML syntax errors and a top level that is not a sequence are structural
 * failures, not empty blocks: silently rendering a typo as a code fence would
 * publish the author's YAML rather than their timeline.
 */
export function parseTimeline(source: string): TimelineEntry[] | undefined {
  if (source.trim() === '') return undefined;
  let parsed: unknown;
  try {
    parsed = parseYaml(source);
  } catch (error) {
    throw new TimelineError(
      `is not valid YAML: ${error instanceof Error ? error.message.split('\n')[0]! : String(error)}`,
      0,
    );
  }
  if (!Array.isArray(parsed)) throw new TimelineError('is not a YAML sequence', 0);
  if (parsed.length === 0) return undefined;

  return parsed.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TimelineError('is not a mapping', index);
    }
    const item = raw as Record<string, unknown>;
    const structured = Object.keys(item).some((key) => STRUCTURED_KEYS[key] === true);
    return structured ? structuredEntry(item, index) : plainEntry(item, index);
  });
}

/**
 * HTML `<time datetime>` shapes this renderer emits, validated against the
 * calendar rather than the digits: `2024-99-99` is a string that looks like a
 * date, and emitting it would hand assistive technology an impossible instant.
 */
const ISO_DATE =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/;

const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function calendarDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (match === null) return false;
  const [, year, month = '01', day, hour, minute, second] = match;
  const monthIndex = Number(month);
  if (monthIndex < 1 || monthIndex > 12) return false;
  if (day !== undefined) {
    const leap = Number(year) % 4 === 0 && (Number(year) % 100 !== 0 || Number(year) % 400 === 0);
    const longest = MONTH_DAYS[monthIndex - 1]! + (monthIndex === 2 && leap ? 1 : 0);
    if (Number(day) < 1 || Number(day) > longest) return false;
  }
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59)) return false;
  if (second !== undefined && Number(second) > 59) return false;
  return true;
}

function titleNode(entry: TimelineEntry): ElementNode {
  return {
    type: 'element',
    tagName: 'strong',
    properties: { className: ['vertical-timeline-title'] },
    children: [{ type: 'text', value: entry.title }],
  };
}

function entryNode(entry: TimelineEntry): ElementNode {
  const children: ElementNode[] = [
    {
      type: 'element',
      tagName: 'time',
      properties: {
        className: ['vertical-timeline-date'],
        ...(calendarDate(entry.date) ? { datetime: entry.date } : {}),
      },
      children: [{ type: 'text', value: entry.date }],
    },
    titleNode(entry),
  ];
  if (entry.tag !== undefined) {
    children.push({
      type: 'element',
      tagName: 'span',
      properties: { className: ['vertical-timeline-tag'] },
      children: [{ type: 'text', value: entry.tag }],
    });
  }
  if (entry.body !== undefined) {
    children.push({
      type: 'element',
      tagName: 'p',
      properties: { className: ['vertical-timeline-body'] },
      children: [{ type: 'text', value: entry.body }],
    });
  }
  return {
    type: 'element',
    tagName: 'li',
    properties: { className: ['vertical-timeline-item'] },
    children,
  };
}

/** The ordered list for one parsed timeline. */
export function timelineNode(entries: readonly TimelineEntry[]): ElementNode {
  return {
    type: 'element',
    tagName: 'ol',
    properties: { className: ['vertical-timeline'] },
    children: entries.map(entryNode),
  };
}
