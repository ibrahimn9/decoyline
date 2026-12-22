// `pnpm report:correctness`: runs the tests behind each correctness and reliability requirement,
// measures the test coverage of the logic that decides what is copied (NFR-QLT-01), and writes
// reports/correctness.md. Needs Docker. It reads what the latest 20 GB run found, if there is one.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

/** A requirement and the tests that show it: a file, and the titles that count (all by default). */
interface Shown {
  id: string;
  says: string;
  tests: readonly [file: string, titles?: RegExp][];
}

const ENGINE = 'packages/engine/test/';
const WORKER = 'apps/worker/test/';

const REQUIREMENTS: readonly Shown[] = [
  {
    id: 'NFR-COR-01',
    says: 'All foreign keys in a master are created and validated by PostgreSQL, not only by us.',
    tests: [
      [`${ENGINE}slice-random.int.test.ts`],
      [`${ENGINE}plan.int.test.ts`, /without a broken link/],
      [`${ENGINE}mask-copy.int.test.ts`, /only valid links/],
      [`${ENGINE}refresh.int.test.ts`, /every row and link/],
      [`${ENGINE}slice-walk.test.ts`, /points nowhere/],
    ],
  },
  {
    id: 'NFR-COR-02',
    says: 'Same snapshot, rules and key give identical data.',
    tests: [
      [`${ENGINE}mask-copy.int.test.ts`, /same again with the same key/],
      [`${ENGINE}plan.int.test.ts`, /same every time/],
      [`${ENGINE}slice-walk.test.ts`, /in any order of work|same order and counts the same/],
      [`${ENGINE}slice-ordered.test.ts`],
    ],
  },
  {
    id: 'NFR-COR-03',
    says: 'Row counts read, kept and loaded agree for every table.',
    tests: [[`${ENGINE}refresh.int.test.ts`, /every row and link/]],
  },
  {
    id: 'NFR-COR-04',
    says: 'Remapping matches the published NIST samples in CI.',
    tests: [[`${ENGINE}mask-ff1.test.ts`]],
  },
  {
    id: 'M3',
    says: 'Slicing is correct on cycles, self-references, composite keys and partitioned tables.',
    tests: [
      [`${ENGINE}slice-random.int.test.ts`],
      [
        `${ENGINE}plan.int.test.ts`,
        /overlapping loops|without a primary key|depend on another column/,
      ],
      [`${ENGINE}slice-walk.test.ts`, /points to itself|other lines/],
      [`${ENGINE}read-odd-structures.int.test.ts`, /partition/],
      [`${ENGINE}refresh-links.int.test.ts`],
    ],
  },
  {
    id: 'NFR-REL-01',
    says: 'Killing the worker at any step leaves no open copy and no orphan database after restart.',
    tests: [
      [`${WORKER}refresh.int.test.ts`, /dies|killed|step/],
      [`${ENGINE}refresh.int.test.ts`, /leaves nothing behind/],
    ],
  },
  {
    id: 'NFR-REL-02',
    says: 'Jobs are safe to run twice.',
    tests: [
      [`${WORKER}make-plan.int.test.ts`, /starts again/],
      [`${WORKER}refresh.int.test.ts`, /only one worker|next worker/],
      [`${WORKER}copies.int.test.ts`, /finished by the next worker/],
    ],
  },
  {
    id: 'NFR-REL-03',
    says: 'A full disk stops a refresh cleanly and doesn’t damage existing copies.',
    tests: [[`${WORKER}full-disk.int.test.ts`]],
  },
];

/** NFR-QLT-01: the folders that hold slicing, masking and detection. */
const LOGIC = { slicing: 'slice', masking: 'mask', detection: 'detect' } as const;

interface VitestResult {
  testResults: {
    name: string;
    assertionResults: { fullName: string; status: string; duration?: number | null }[];
  }[];
}

const work = mkdtempSync(join(tmpdir(), 'decoyline-correctness-'));
const say = (line: string) => process.stdout.write(`${line}\n`);

function vitest(args: readonly string[]): number {
  const run = spawnSync('pnpm', ['exec', 'vitest', 'run', ...args], {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  return run.status ?? 1;
}

try {
  const files = [...new Set(REQUIREMENTS.flatMap(({ tests }) => tests.map(([file]) => file)))];
  say(`running ${files.length} test files`);
  const output = join(work, 'tests.json');
  const testsExit = vitest([
    ...files,
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${output}`,
  ]);
  const results = JSON.parse(readFileSync(output, 'utf8')) as VitestResult;
  const byFile = new Map(
    results.testResults.map(({ name, assertionResults }) => [
      relative(root, name),
      assertionResults,
    ]),
  );

  say('measuring coverage');
  const coverageExit = vitest([
    '--project',
    'unit',
    '--coverage',
    `--coverage.reportsDirectory=${join(work, 'coverage')}`,
  ]);
  const summaryFile = join(work, 'coverage', 'coverage-summary.json');
  // Without a summary every share below says "none", and the report says it failed.
  const summary = (
    existsSync(summaryFile) ? JSON.parse(readFileSync(summaryFile, 'utf8')) : {}
  ) as Record<string, Record<'lines' | 'statements' | 'branches' | 'functions', Counted>>;

  const lines: string[] = [];
  let failed = testsExit !== 0 || coverageExit !== 0;
  for (const { id, says, tests } of REQUIREMENTS) {
    const counted = tests.flatMap(([file, titles]) =>
      (byFile.get(file) ?? []).filter(({ fullName }) => !titles || titles.test(fullName)),
    );
    const passed = counted.filter(({ status }) => status === 'passed').length;
    if (counted.length === 0 || passed !== counted.length) failed = true;
    lines.push(`### ${id}: ${says}`, '');
    lines.push(`**${passed} of ${counted.length} tests passed.**`, '');
    for (const [file, titles] of tests) {
      const found = (byFile.get(file) ?? []).filter(
        ({ fullName }) => !titles || titles.test(fullName),
      );
      for (const { fullName, status } of found) {
        lines.push(
          `- ${status === 'passed' ? 'passed' : status.toUpperCase()}: ${fullName} (\`${file}\`)`,
        );
      }
      if (found.length === 0) {
        failed = true;
        lines.push(`- NO TEST FOUND in \`${file}\``);
      }
    }
    lines.push('');
  }

  const coverage = Object.entries(LOGIC).map(([name, folder]) => {
    const inside = Object.entries(summary).filter(([file]) =>
      file.includes(`/packages/engine/src/${folder}/`),
    );
    const add = (key: 'lines' | 'branches' | 'functions') =>
      inside.reduce<Counted>(
        (sum, [, counts]) => ({
          covered: sum.covered + counts[key].covered,
          total: sum.total + counts[key].total,
        }),
        { covered: 0, total: 0 },
      );
    return {
      name,
      folder,
      files: inside.length,
      lines: add('lines'),
      branches: add('branches'),
      functions: add('functions'),
    };
  });
  const share = ({ covered, total }: Counted) =>
    total === 0 ? 'none' : `${((100 * covered) / total).toFixed(1)}% (${covered} of ${total})`;

  writeFileSync(
    join(root, 'reports', 'correctness.md'),
    `# Correctness and reliability

Made by \`pnpm report:correctness\` on ${new Date().toISOString().slice(0, 10)}, with PostgreSQL 18 in containers on the development laptop. Every test below ran in this run; none is assumed from an earlier one. ${failed ? '**Some tests failed or are missing: see below.**' : 'All of them passed.'}

The integration tests build real masters and copies, and PostgreSQL validates every foreign key in them. \`pnpm test:integration:all\` runs them on PostgreSQL 15 to 19; this report uses 18 only.

${atReferenceSize()}
## What each requirement rests on

${lines.join('\n')}
## Test coverage of the logic (NFR-QLT-01)

The target is at least 90% of slicing, masking and detection. Measured with the unit tests only, by V8.

| Logic | Folder | Files | Lines | Branches | Functions |
|---|---|---|---|---|---|
${coverage.map(({ name, folder, files, lines: l, branches, functions }) => `| ${name} | \`packages/engine/src/${folder}\` | ${files} | ${share(l)} | ${share(branches)} | ${share(functions)} |`).join('\n')}

Lines count as covered when a test ran them, which shows where tests are missing, not that the code is right. The integration tests run the same code again against PostgreSQL and are not counted here.
`,
  );
  say(`wrote reports/correctness.md${failed ? ', with failures' : ''}`);
  process.exitCode = failed ? 1 : 0;
} finally {
  rmSync(work, { recursive: true, force: true });
}

interface Counted {
  covered: number;
  total: number;
}

/** What the latest refresh of the 20 GB reference source showed, if one ran. */
function atReferenceSize(): string {
  const data = join(root, 'reports', 'data');
  if (!existsSync(data)) return '';
  const runs = readdirSync(data)
    .filter((name) => /^load-20gb-[\d._]+\.json$/.test(name))
    .map((name) => JSON.parse(readFileSync(join(data, name), 'utf8')) as LoadRun);
  const results = runs.flatMap(({ results }) => results).filter(({ refresh }) => refresh);
  const last = results.at(-1);
  if (!last?.refresh || !last.report) return '';
  const { refresh, report } = last;
  return `## At the reference size

One refresh of the invented 20 GB source (see [load.md](load.md)) chose ${refresh.rows?.toLocaleString('en') ?? '?'} rows. PostgreSQL validated every foreign key of the master while building it, and the leak check read ${report.rows.toLocaleString('en')} rows${report.rows === refresh.rows ? ': the same count' : ': **a different count**'}. ${report.passed ? 'The refresh was released.' : '**The refresh was not released.**'}

`;
}

interface LoadRun {
  results: {
    refresh?: { rows?: number | null };
    report?: { rows: number; passed: boolean };
  }[];
}
