// `pnpm report:leak`: runs `leak:check` as CI does, and writes its whole answer to reports/leak.md
// with what the leak check of the latest 20 GB refresh found. Needs `pnpm build` and Docker.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { CheckReport } from '@decoyline/contracts';

const root = fileURLToPath(new URL('../', import.meta.url));

const started = performance.now();
const run = spawnSync('node', ['scripts/leak-check.ts'], { cwd: root, encoding: 'utf8' });
const seconds = (performance.now() - started) / 1000;
const output = `${run.stdout}${run.stderr}`.trim();
process.stdout.write(`${output}\n`);
const passed = run.status === 0;

writeFileSync(
  join(root, 'reports', 'leak.md'),
  `# Leak check

Made by \`pnpm report:leak\` on ${new Date().toISOString().slice(0, 10)}. ${passed ? `\`leak:check\` passed in ${Math.round(seconds)} s.` : '**`leak:check` FAILED.**'}

\`leak:check\` runs the real api and worker against a source full of canaries: unique invented values in every column type, JSON, arrays, free text, comments, defaults and enum labels. It refreshes, makes copies, and kills the worker at 11 points of a refresh. Then it searches for every canary in the copies, the unfinished masters, the files of both PostgreSQL servers, the logs, our own database, the metrics of both processes and every answer of the endpoints that read. It also proves that the search can find something: it plants a value and expects to find it.

"No original value found" is what it can say. It doesn't make a copy anonymous, and a copy is still treated as private.

${atReferenceSize()}
## Its whole answer

\`\`\`
${output}
\`\`\`
`,
);
process.exitCode = passed ? 0 : 1;

/** The leak check of the latest refresh of the 20 GB reference source, if one ran. */
function atReferenceSize(): string {
  const data = join(root, 'reports', 'data');
  if (!existsSync(data)) return '';
  const reports = readdirSync(data)
    .filter((name) => /^load-20gb-[\d._]+\.json$/.test(name))
    .flatMap(
      (name) =>
        (
          JSON.parse(readFileSync(join(data, name), 'utf8')) as {
            results: { report?: CheckReport }[];
          }
        ).results,
    )
    .flatMap(({ report }) => (report ? [report] : []));
  const report = reports.at(-1);
  if (!report) return '';
  const { originals, columns } = report;
  const findings = report.findings.map(
    ({ place, count, message }) => `- ${place}: ${count}. ${message}`,
  );
  return `## At the reference size

The product's own leak check of one refresh of the invented 20 GB source (see [load.md](load.md)): ${report.passed ? '**passed, no original value found**' : '**failed**'}.

| | |
|---|---|
| Rows read | ${report.rows.toLocaleString('en')} |
| Values compared | ${report.values.toLocaleString('en')} |
| Originals remembered as fingerprints | ${originals.fingerprints.toLocaleString('en')} |
| Originals searched for | ${originals.searched.toLocaleString('en')} |
| Too short to search for | ${originals.short.toLocaleString('en')} |
| Too common to search for | ${originals.common.toLocaleString('en')} |
| Columns masked, kept, left out | ${columns.masked}, ${columns.kept}, ${columns.left_out} |

${findings.length === 0 ? 'Findings: none.' : `Findings:\n\n${findings.join('\n')}`}

What it can't see: ${report.limits}
`;
}
