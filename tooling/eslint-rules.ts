// Decoyline's own lint rules, kept apart from eslint.config.js so that eslint-rules.test.ts can
// prove each one fires. Sources: technical specification §2 (import rules) and §3 (SQL names).

import type { Linter } from 'eslint';

interface ImportPattern {
  regex: string;
  message: string;
  importNames?: string[];
}

interface SyntaxRule {
  selector: string;
  message: string;
}

const DRIVERS = 'pg|pg-[a-z-]+|kysely|graphile-worker';

const noDrivers = (message: string): ImportPattern => ({
  regex: `^(${DRIVERS})(/|$)`,
  message,
});

const noApps: ImportPattern = {
  regex: '^@decoyline/(api|worker|web)(/|$)',
  message: 'Nothing imports an app; share code through packages/ (tech spec §2).',
};

const noBackDoor: ImportPattern = {
  regex: '^\\.{1,2}/(.*/)?(packages|apps)/',
  message: 'Import another package by its name, so the import rules can see it.',
};

/** detect, slice and mask: the same input always gives the same answer (tech spec §2). */
const PURE = 'detect, slice and mask are pure: no database driver, clock, random source or I/O.';

/** Opening an original value is for detection, masking and the leak check (tech spec §3). */
const noReveal: ImportPattern = {
  regex: '(^|/)original\\.ts$',
  importNames: ['reveal'],
  message: 'Only detection, masking and the leak check may open an original value (BR-31).',
};

const pureImports: ImportPattern[] = [
  noDrivers(PURE),
  { regex: '^node:(?!(crypto|buffer|util)$)', message: PURE },
  // Without the `node:` prefix, the same modules would slip past the line above.
  {
    regex: '^(fs|net|tls|http|https|dns|crypto|child_process|worker_threads|timers|os)(/|$)',
    message: PURE,
  },
  {
    regex: '^node:crypto$',
    importNames: [
      'default',
      'getRandomValues',
      'randomBytes',
      'randomFill',
      'randomFillSync',
      'randomInt',
      'randomUUID',
      'randomUUIDv7',
      'webcrypto',
    ],
    message: PURE,
  },
  { regex: '(^|/)(structure|copy|check)(/|$)', message: PURE },
];

const pureSyntax: SyntaxRule[] = [
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: PURE },
  { selector: "CallExpression[callee.name='Date']", message: PURE },
  { selector: 'ImportExpression', message: PURE },
];

const pureRules: Linter.RulesRecord = {
  'no-restricted-properties': [
    'error',
    { object: 'Date', property: 'now', message: PURE },
    { object: 'Math', property: 'random', message: PURE },
  ],
  'no-restricted-globals': [
    'error',
    ...['crypto', 'fetch', 'performance', 'process', 'setInterval', 'setTimeout'].map((name) => ({
      name,
      message: PURE,
    })),
  ],
};

const SQL_TEXT =
  'Never build SQL from strings. Use the sql`…` tag from @decoyline/engine/sql for names and parameters for values (tech spec §3).';

const sqlSyntax: SyntaxRule[] = [
  {
    selector:
      "CallExpression[callee.property.name='query'] > TemplateLiteral.arguments[expressions.length>0]",
    message: SQL_TEXT,
  },
  {
    selector: "CallExpression[callee.property.name='query'] > BinaryExpression.arguments",
    message: SQL_TEXT,
  },
  {
    // { text: `… ${x}`, values: […] }
    selector:
      "CallExpression[callee.property.name='query'] > ObjectExpression.arguments > Property[key.name='text'] > :matches(TemplateLiteral[expressions.length>0], BinaryExpression)",
    message: SQL_TEXT,
  },
];

const imports = (...patterns: ImportPattern[]): Linter.RulesRecord => ({
  'no-restricted-imports': ['error', { patterns: [...patterns, noApps, noBackDoor] }],
});

const syntax = (...rules: SyntaxRule[]): Linter.RulesRecord => ({
  'no-restricted-syntax': ['error', ...rules],
});

const PURE_FILES = ['packages/engine/src/{detect,slice,mask}/**'];
const CODE = ['**/*.{js,ts,tsx}'];

/**
 * ESLint doesn't merge the options of one rule across config objects: the last match wins. So
 * each scope lists its complete set, and the order below goes from general to specific.
 */
export const projectConfigs: Linter.Config[] = [
  {
    name: 'decoyline/sql',
    files: CODE,
    rules: syntax(...sqlSyntax),
  },
  {
    name: 'decoyline/packages',
    files: ['packages/**'],
    rules: imports(),
  },
  {
    name: 'decoyline/runtime',
    files: ['packages/runtime/**'],
    rules: imports(noDrivers('Only db, testing and the engine use a database driver.')),
  },
  {
    name: 'decoyline/engine',
    files: ['packages/engine/src/**'],
    rules: imports(noReveal, {
      regex: '^(@nestjs/|react|fastify|@decoyline/(?!contracts(/|$)))',
      message: 'The engine has no framework inside, so it can be replaced (ADR-002).',
    }),
  },
  {
    name: 'decoyline/engine-pure',
    files: PURE_FILES,
    rules: { ...imports(...pureImports), ...syntax(...sqlSyntax, ...pureSyntax), ...pureRules },
  },
  {
    name: 'decoyline/engine-slice',
    files: ['packages/engine/src/slice/**'],
    rules: imports(noReveal, ...pureImports),
  },
  {
    name: 'decoyline/contracts',
    files: ['packages/contracts/src/**'],
    rules: imports({
      regex: '^(?!\\.{1,2}/|zod(/|$))',
      message: 'contracts runs in the browser too: it imports only zod and its own files.',
    }),
  },
  {
    name: 'decoyline/apps',
    files: ['apps/**'],
    rules: imports(noDrivers('Apps reach our database through @decoyline/db.')),
  },
  {
    // An allow list: a new engine module is refused here until someone decides the API may use it.
    name: 'decoyline/api',
    files: ['apps/api/src/**'],
    rules: imports(noDrivers('Apps reach our database through @decoyline/db.'), {
      regex: '^@decoyline/(engine(?!/sql$)|runtime/)',
      message:
        "The API can't reach a source or open secrets, so it may import only @decoyline/engine/sql and @decoyline/runtime (tech spec §2, ADR-011).",
    }),
  },
  {
    name: 'decoyline/web',
    files: ['apps/web/src/**'],
    rules: imports(
      {
        regex: '^@decoyline/(?!contracts(/|$))',
        message: 'The interface imports only @decoyline/contracts (tech spec §2).',
      },
      { regex: '^node:', message: 'The interface runs in a browser.' },
    ),
  },
];
