/** A place in a JSON value: object keys, and `null` for "any item of a list". */
export type JsonPath = readonly (string | null)[];

const PLAIN_KEY = /^[A-Za-z_][\w-]*$/;
const STEP = /\.([A-Za-z_][\w-]*)|\[\*\]|\[("(?:[^"\\]|\\.)*")\]/y;

/** `$.contact.email`, `$.items[*].label`, `$["odd key"]`. */
export const writePath = (path: JsonPath): string =>
  path.reduce<string>((text, step) => {
    if (step === null) return `${text}[*]`;
    return PLAIN_KEY.test(step) ? `${text}.${step}` : `${text}[${JSON.stringify(step)}]`;
  }, '$');

/** Null if the text is no path. */
export function readPath(text: string): JsonPath | null {
  if (!text.startsWith('$')) return null;
  const path: (string | null)[] = [];
  STEP.lastIndex = 1;
  while (STEP.lastIndex < text.length) {
    const step = STEP.exec(text);
    if (!step) return null;
    try {
      path.push(step[1] ?? (step[2] === undefined ? null : (JSON.parse(step[2]) as string)));
    } catch {
      return null;
    }
  }
  return path;
}
