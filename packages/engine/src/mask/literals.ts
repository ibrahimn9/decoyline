import { MaskError } from './error.ts';

/** A value of several parts, as PostgreSQL prints it: what is around the parts, and the parts. */
export interface Parts {
  /** One more than there are items. */
  around: string[];
  items: (string | null)[];
}

/**
 * Takes an array apart: `{a,"b c",NULL}`, also nested or with `[0:1]=` in front. Every item is
 * written back in quotes, which each type accepts, so no item can be read as structure or NULL.
 */
export function splitArray(text: string): Parts {
  const around: string[] = [];
  const items: (string | null)[] = [];
  const start = text.indexOf('{');
  if (start < 0) throw new MaskError('a list has an unknown form');
  let outside = text.slice(0, start);
  let depth = 0;
  let at = start;
  while (at < text.length) {
    const character = text[at] ?? '';
    if (character === '{' || character === '}' || character === ',') {
      depth += character === '{' ? 1 : character === '}' ? -1 : 0;
      outside += character;
      at += 1;
      continue;
    }
    around.push(outside);
    outside = '';
    if (character === '"') {
      let item = '';
      for (at += 1; text[at] !== '"'; at += 1) {
        if (text[at] === '\\') at += 1;
        if (at >= text.length) throw new MaskError('a list has an unknown form');
        item += text[at] ?? '';
      }
      at += 1;
      items.push(item);
    } else {
      const end = at;
      while (at < text.length && text[at] !== ',' && text[at] !== '}') at += 1;
      const item = text.slice(end, at);
      items.push(item === 'NULL' ? null : item);
    }
  }
  if (depth !== 0) throw new MaskError('a list has an unknown form');
  around.push(outside);
  return { around, items };
}

export function joinArray({ around, items }: Parts): string {
  return join({
    around,
    items: items.map((item) =>
      item === null ? 'NULL' : `"${item.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`,
    ),
  });
}

/** An end of a range of dates: in quotes if it has a time. */
const END = /"([^"]*)"|[^[\](){},"]+/g;

/** Takes a range or a list of ranges of dates apart. `empty` has no parts. */
export function splitRange(text: string): Parts {
  if (text === 'empty') return { around: [text], items: [] };
  const around: string[] = [];
  const items: string[] = [];
  let from = 0;
  for (const end of text.matchAll(END)) {
    around.push(text.slice(from, end.index));
    items.push(end[1] ?? end[0]);
    from = end.index + end[0].length;
  }
  around.push(text.slice(from));
  return { around, items };
}

export const joinRange = ({ around, items }: Parts): string =>
  join({ around, items: items.map((item) => `"${item ?? ''}"`) });

const join = ({ around, items }: Parts): string =>
  around.map((text, i) => text + (items[i] ?? '')).join('');
