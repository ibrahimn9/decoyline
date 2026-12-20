// `node reports/detection.ts`: measures the detectors on the detection set and writes
// reports/detection.md (LLD 2 §6).
import { writeFileSync } from 'node:fs';

import { DETECTION_SET } from '../packages/engine/test/detection/set.ts';
import { judgeAll, scoreOf } from '../packages/engine/test/detection/measure.ts';
import type { Judged } from '../packages/engine/test/detection/measure.ts';

const judged = judgeAll();
const percent = ([part, all]: [number, number]) =>
  `${((100 * part) / all).toFixed(1)}% (${part} of ${all})`;

const row = (name: string, columns: readonly Judged[]) => {
  const score = scoreOf(columns);
  const cells = [score.recall, score.precision, score.rightKind, score.groupRight].map(percent);
  return `| ${[name, score.columns, score.wronglyKeep.length, ...cells].join(' | ')} |`;
};
const languages = { en: 'English', fr: 'French', es: 'Spanish', de: 'German' } as const;
const wrong = judged.filter(({ found, expected }) => found.kind !== expected);

writeFileSync(
  new URL('detection.md', import.meta.url),
  `# How well personal data is recognised

Made by \`node reports/detection.ts\`. ${DETECTION_SET.length} invented columns, 200 invented values each, in four languages. Some have good names, some have old abbreviations, some have names that say nothing.

| | Columns | Keep suggested for personal data | Found | Right when it says personal | Right kind | Right when sure (70+) |
|---|---|---|---|---|---|---|
${row('**All**', judged)}
${Object.entries(languages)
  .map(([code, name]) =>
    row(
      name,
      judged.filter(({ language }) => language === code),
    ),
  )
  .join('\n')}

- **Keep suggested for personal data** is the only dangerous mistake, and even then a person decides. It also counts columns where we should say "please decide", such as religion or salary.
- **Found:** of the columns with a personal kind, those we call personal.
- A column that isn't recognised stays Needs review, so it is left out. It costs a person time. It doesn't leak.

## How far to trust this

**The numbers above are on the set the rules were improved with, so expect less on a real database.** On the first run, before anything was changed, the same set gave: found 86.9% (284 of 327), right when it says personal 99.6% (284 of 285), and Keep wrongly suggested for **13** columns. That first run is the fairer guide, but not an independent one: the same author wrote the rules and the set. No real database has been tried.

## Every column judged differently from a careful person

| Column | Language | Expected | Answer |
|---|---|---|---|
${wrong
  .map(
    ({ table, column, language, expected, found }) =>
      `| \`${table}.${column}\` | ${languages[language]} | ${expected ?? 'please decide'} | ${found.kind ?? 'can’t tell'}: ${found.reason} |`,
  )
  .join('\n')}
`,
);
process.stdout.write(`${percent(scoreOf(judged).recall)} found; see reports/detection.md\n`);
