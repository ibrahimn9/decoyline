import { readFile } from 'node:fs/promises';

import {
  PG_TOOLS,
  searchDatabase,
  searchText,
  startCopiesServer,
  startSampleSource,
  testedMajors,
  urlFor,
  withClient,
} from '@decoyline/testing';
import type { SampleSource, TestCopies } from '@decoyline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { addressOf } from './support.ts';
import { runSteps } from '../src/master/script.ts';
import { CopiesServer, randomName, readLocale } from '../src/master/server.ts';
import { readStructureScript } from '../src/master/structure.ts';
import { definitionPrint, objectRuleKey, structureOfCopy } from '../src/plan/index.ts';
import type { ObjectRules } from '../src/plan/index.ts';
import { readStructure, shareSnapshot, withSource } from '../src/structure/index.ts';
import type { Definition, Structure } from '../src/structure/index.ts';

const PRINT_KEY = Buffer.alloc(32, 9);

describe.each(testedMajors())('the structure of a copy on PostgreSQL %i (ADR-023)', (major) => {
  let source: SampleSource;
  let copies: TestCopies;

  beforeAll(async () => {
    [source, copies] = await Promise.all([startSampleSource(major), startCopiesServer(major)]);
  });
  afterAll(async () => {
    await Promise.all([source.stop(), copies.stop()]);
  });

  /** Builds an empty copy. `keep` are the definitions a person decided to keep. */
  async function build(keep: (definition: Definition) => boolean, database = 'shop') {
    const address = { ...addressOf(source.readerUrl), database };
    return withSource(address, async (session) => {
      const found = await readStructure(session);
      const rules: ObjectRules = new Map(
        found.definitions
          .filter(keep)
          .map(({ kind, identity, text }) => [
            objectRuleKey(kind, identity),
            { keep: true, forPrint: definitionPrint(PRINT_KEY, text) },
          ]),
      );
      const { structure, leftOut } = structureOfCopy(found, rules, PRINT_KEY);
      const script = await readStructureScript(
        { directory: PG_TOOLS, version: major },
        address,
        await shareSnapshot(session),
        structure,
        leftOut,
      );
      const server = await CopiesServer.open(copies.workerUrl);
      try {
        await server.prepare(major);
        const name = randomName('dl_m_');
        await server.createMaster(name, await readLocale(session.client));
        const builder = await server.createBuilder(name);
        const client = await server.connectBuilder(name, builder);
        try {
          await runSteps(client, script.before);
          await runSteps(client, script.after);
        } finally {
          await client.end();
        }
        await server.dropBuilder(name, builder.name);
        const url = urlFor(copies.adminUrl, { database: name });
        const copy = await withClient(url, async (client) => {
          await client.query('SET search_path = pg_catalog');
          return readStructure({ client, version: major });
        });
        const report = [...leftOut.report, ...script.refused].map(
          ({ kind, name, reason }) => `${kind} ${name}: ${reason}`,
        );
        return { url, found, structure, copy, report };
      } finally {
        await server.close();
      }
    });
  }

  const columnsOf = ({ tables }: Structure) =>
    tables
      .filter(({ problem }) => problem === null)
      .flatMap(({ schema, name, columns }) =>
        columns
          .filter(({ absent }) => !absent)
          .map((column) => `${schema}.${name}.${column.name} ${column.typeName}`),
      );
  const linksOf = ({ links }: Structure) =>
    links
      .filter(({ enforced }) => enforced)
      .map(
        ({ child, childColumns, parent }) => `${child.name} ${childColumns.join()} ${parent.name}`,
      )
      .sort();
  const textsOf = ({ definitions }: Structure) =>
    definitions.map(({ kind, identity, text }) => `${kind} ${identity}: ${text}`);

  it('has none of the canaries when nobody decided, and says what is missing', async () => {
    const { url, structure, copy, report } = await build(() => false);
    expect(await withClient(url, (admin) => searchDatabase(admin))).toEqual([]);
    expect(searchText(JSON.stringify(report), 'report')).toEqual([]);
    expect(searchText(await copies.logs(), 'log of the copies server')).toEqual([]);

    expect(columnsOf(copy)).toEqual(columnsOf(structure));
    expect(linksOf(copy)).toEqual(linksOf(structure));
    expect(copy.tables.find(({ name }) => name === 'regions')?.partitioned).toBe(false);
    expect(copy.tables.find(({ name }) => name === 'orders')?.partitioned).toBe(true);
    const undecided = 'its text needs a decision';
    expect(report).toEqual(
      expect.arrayContaining([
        `function objects.f_plpgsql(pg_catalog.text): ${undecided}`,
        `default of the column objects.tickets.owner: ${undecided}`,
        `formula of the column objects.tickets.summary: ${undecided}`,
        `labels of the type types.mood: ${undecided}`,
        `default and checks of the type types.nickname: ${undecided}`,
        'partitions of the table objects.regions: one of them can’t be in a copy, so all rows are in one table',
      ]),
    );
    expect(report.filter((line) => /dblink|_RETURN|gist_/.test(line))).toEqual([]);
  });

  it('has everything a person kept, with the same text', async () => {
    const { found, structure, copy, report } = await build(() => true);
    expect(columnsOf(copy)).toEqual(columnsOf(structure));
    expect(linksOf(copy)).toEqual(linksOf(found));
    const missing = textsOf(found).filter((text) => !textsOf(copy).includes(text));
    // Both are never copied, whoever decides.
    expect(missing.map((text) => text.split(':')[0])).toEqual(
      ['function objects.f_settings()', 'function objects.on_ddl()'].filter((name) =>
        missing.some((text) => text.startsWith(name)),
      ),
    );
    expect(report).toEqual([
      'function objects.f_settings(): only a superuser can give it the settings it has',
    ]);
  });

  it('leaves out everything that needs something left out', async () => {
    const sql = await readFile(new URL('fixtures/hard-structure.sql', import.meta.url), 'utf8');
    await withClient(source.adminUrl, (admin) => admin.query('CREATE DATABASE hard'));
    await withClient(urlFor(source.adminUrl, { database: 'hard' }), (admin) => admin.query(sql));
    const { url, copy, structure, report } = await build(() => false, 'hard');
    await withClient(url, async (admin) => {
      const one = async (query: string) =>
        (await admin.query<{ found: string }>(query)).rows[0]?.found;
      expect(
        await one(`SELECT string_agg(relname, ' ' ORDER BY relname) AS found FROM pg_class
                   WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'S')`),
      ).toBe(
        'children children_id_seq event_notes events events_new events_old fragile fragile_id_seq heirs keyed parents region_notes regions',
      );
      const texts = await one(
        `SELECT concat_ws(' ',
           (SELECT string_agg(pg_get_constraintdef(oid), ' ') FROM pg_constraint),
           (SELECT string_agg(prosrc, ' ') FROM pg_proc WHERE oid >= 16384),
           (SELECT string_agg(seqstart::text, ' ') FROM pg_sequence)) AS found`,
      );
      expect(texts).toMatch(/a,b/);
      expect(texts).not.toMatch(/jane|777|555/);
      expect((await admin.query('SELECT FROM pg_index WHERE NOT indisvalid')).rows).toEqual([]);
      const fragile = `SELECT FROM pg_class WHERE relpersistence = 'u'`;
      expect((await admin.query(fragile)).rows).toEqual([]);
    });
    const ofTables = /heirs|parents|children|regions\./;
    expect(columnsOf(copy).filter((name) => ofTables.test(name))).toEqual([
      'public.children.id integer',
      'public.children.parent_id integer',
      'public.children.noted public.judged',
      'public.heirs.id integer',
      'public.heirs.plain text',
      'public.heirs.length integer',
      'public.heirs.extra text',
      'public.parents.id integer',
      'public.parents.plain text',
      'public.parents.length integer',
      'public.regions.id integer',
      'public.regions.region text',
      'public.regions.note text',
    ]);
    expect(linksOf(copy)).toEqual(linksOf(structure));
    const problems = structure.tables.filter(({ problem }) => problem !== null);
    expect(problems.map(({ name }) => name)).toEqual(['of_type']);
    expect(report).toMatchInlineSnapshot(`
      [
        "domain constraint judged_check on public.judged: it needs the function public.judge(pg_catalog.text)",
        "formula of the column public.heirs.length: its text needs a decision",
        "formula of the column public.parents.length: its text needs a decision",
        "function public.judge(pg_catalog.text): its text needs a decision",
        "function public.reads_view(): it needs the type public.second_view",
        "function public.sealed(pg_catalog.text): only a superuser can mark a function as leakproof",
        "index public.events_who_idx: its text needs a decision",
        "index public.judged_index: it needs the function public.judge(pg_catalog.text)",
        "index public.odd_index: it needs the table column public.parents.odd",
        "index public.only_here: it needs the table public.regions_a1",
        "partitions of the table public.regions: one of them can’t be in a copy, so all rows are in one table",
        "sequence public.odd_numbers: it needs the table column public.parents.odd",
        "table public.of_type: it needs the type public.odd_pair",
        "table column public.heirs.odd: it needs something of an extension",
        "table column public.parents.odd: it needs something of an extension",
        "table constraint parents_id_odd_key on public.parents: it needs the table column public.parents.odd",
        "table constraint parents_odd_check on public.heirs: it needs the table column public.heirs.odd",
        "table constraint parents_odd_check on public.parents: it needs the table column public.parents.odd",
        "table constraint parents_plain_check on public.heirs: it needs the function public.judge(pg_catalog.text)",
        "table constraint parents_plain_check on public.parents: it needs the function public.judge(pg_catalog.text)",
        "table constraint who_rule on public.events: its text needs a decision",
        "type public.odd_pair: it needs something of an extension",
        "view public.first_view: it needs the function public.judge(pg_catalog.text)",
        "view public.one_part: it needs the table public.regions_a",
        "view public.second_view: it needs the view public.first_view",
        "view public.sees_odd: it needs something of an extension",
      ]
    `);
  });
});
