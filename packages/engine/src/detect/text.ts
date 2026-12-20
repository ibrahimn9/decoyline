import type { Kind } from './kinds.ts';
import { isCard, isEmail, isIban, isPhone, isSecret } from './values.ts';

/**
 * Finds personal data inside the text of a definition: a function body, a check, a view…
 * (BR-14, ADR-017). Email, phone, card and IBAN are searched in the whole text, comments included.
 * Secrets only in quoted strings and comments, because long names in code look random too.
 *
 * Every repetition has a limit, so a hostile definition can't make this slow.
 */
export function kindsInText(text: string): Kind[] {
  const found = new Set<Kind>();
  const any = (pattern: RegExp, test: (candidate: string) => boolean) => {
    for (const [candidate] of text.matchAll(pattern)) if (test(candidate)) return true;
    return false;
  };

  if (any(/[^\s@,;<>()"'`:=|]{1,64}@[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){1,8}/gi, isEmail)) {
    found.add('email');
  }
  if (any(/(?<![\w.])\(?\+?\d[\d ().\-/]{6,24}\d(?![\w.]*\d)/g, isPhone)) found.add('phone');
  if (any(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, isCard)) found.add('card');
  if (any(/(?<![A-Z0-9])[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}/gi, startsWithIban)) found.add('iban');
  for (const [piece] of text.matchAll(/'[^']{1,4096}'|--[^\n]{1,4096}|\/\*[^*]{1,4096}/g)) {
    if (piece.split(/[^A-Za-z0-9+/_=.~$-]+/).some((word) => isSecret(word))) found.add('secret');
  }
  return [...found].sort();
}

/** The pattern can swallow the words after an IBAN, so shorter beginnings are tried as well. */
function startsWithIban(candidate: string): boolean {
  const compact = candidate.replaceAll(' ', '');
  for (let length = 15; length <= Math.min(34, compact.length); length += 1) {
    if (isIban(compact.slice(0, length))) return true;
  }
  return false;
}
