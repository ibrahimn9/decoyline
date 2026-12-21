import type { Column, HistoryEntry } from '@decoyline/contracts';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { asItIs, groups, isWaiting, keep, mask, shown, together } from '../src/lib/columns.ts';
import { line, WORDS } from '../src/lib/history.ts';
import { branches, why } from '../src/lib/tree.ts';
import type { PlanResult } from '../src/lib/tree.ts';

const column = (change: Partial<Column> = {}): Column => ({
  id: change.name ?? 'id',
  table_id: 't',
  table: 'public.customers',
  name: 'email',
  type: 'text',
  nullable: true,
  unique: false,
  generated: false,
  problem: null,
  state: 'needs_review',
  suggestion: { kind: 'email', confidence: 90, reason: 'The name says so' },
  masks: ['email', 'blank'],
  proposed_mask: { kind: 'email', options: {} },
  mask: null,
  reason: null,
  name_hits_reason: null,
  decided_by: null,
  decided_at: null,
  json_paths: null,
  examples: { email: 'nadia@example.com' },
  ...change,
});

describe('columns on the screen (FR-COL)', () => {
  it('shows the fake of a masked column, and never pretends to know a kept value', () => {
    expect(shown(column({ state: 'masked', mask: { kind: 'email', options: {} } }))).toEqual({
      state: 'masked',
      text: 'nadia@example.com',
      isExample: true,
    });
    expect(shown(column({ state: 'kept' })).text).toBe('The original value');
    expect(shown(column({ state: 'left_out' })).text).toBe('Empty');
  });

  it('shows columns that nobody can decide about as left out, not as waiting', () => {
    for (const one of [column({ generated: true }), column({ problem: 'Unknown type' })]) {
      expect(isWaiting(one)).toBe(false);
      expect(shown(one).state).toBe('left_out');
    }
  });

  it('puts what looks alike together, and never offers to keep what looks personal', () => {
    const plain = { kind: 'plain', confidence: 0, reason: null };
    const found = groups([
      column({ name: 'a' }),
      column({ name: 'b', suggestion: plain, proposed_mask: null }),
      column({ name: 'c', suggestion: plain, proposed_mask: null }),
      column({ name: 'd', suggestion: { ...plain, kind: 'secret' }, proposed_mask: null }),
      column({ name: 'e', suggestion: { ...plain, kind: 'json' } }),
      column({ name: 'f', state: 'kept' }),
    ]);
    expect(found.map(({ kind, action, columns }) => [kind, action, columns.length])).toEqual([
      ['email', 'mask', 1],
      ['secret', 'leave_out', 1],
      ['plain', 'keep', 2],
    ]);
    expect(together('keep', column())).toBeNull();
  });

  it('can say exactly what a column was, to put it back', () => {
    const kept = column({ state: 'kept', reason: 'Public', name_hits_reason: 'Towns' });
    expect(asItIs(kept)).toMatchObject({ state: 'kept', reason: 'Public', mask_kind: null });
    expect(asItIs(kept).name_hits_reason).toBe('Towns');
    expect(mask(column(), { kind: 'name', options: { part: 'last' } })).toMatchObject({
      for_type: 'text',
      state: 'masked',
      mask_kind: 'name',
    });
    expect(keep(column(), '')).not.toHaveProperty('reason');
  });
});

describe('the tables of a plan (FR-SLC-07)', () => {
  const table = (name: string, reason: string, through: string[] = []) => ({
    schema: 'public',
    name,
    rows: 1,
    estimate: 10,
    reason,
    through,
  });
  const link = (child: string, parent: string, mode: 'follow' | 'required') => ({
    child: { schema: 'public', name: child },
    parent: { schema: 'public', name: parent },
    child_columns: ['x'],
    parent_columns: ['id'],
    only_when: null,
    mode,
    chosen: true,
    added: 1,
    filled: 0,
    emptied: 0,
  });

  it('indents what follows under the table it belongs to, and ends with the rest', () => {
    const plan = {
      tables: [
        table('countries', 'whole'),
        table('lines', 'follows', ['public.lines.order_id']),
        table('orders', 'follows', ['public.orders.customer_id']),
        table('customers', 'root'),
        table('logs', 'nothing_needed'),
        table('products', 'needed', ['public.lines.product_id']),
      ],
      links: [
        link('orders', 'customers', 'follow'),
        link('lines', 'orders', 'follow'),
        link('lines', 'products', 'required'),
        // A loop must not go round for ever.
        link('customers', 'orders', 'follow'),
      ],
    } as unknown as PlanResult;
    expect(branches(plan).map(({ table: { name }, level }) => [name, level])).toEqual([
      ['customers', 0],
      ['orders', 1],
      ['lines', 2],
      ['products', 0],
      ['countries', 0],
      ['logs', 0],
    ]);
    expect(why(table('orders', 'follows', ['public.orders.customer_id']))).toBe(
      'Follows customer_id',
    );
    expect(why(table('a', 'follows', ['public.a (x, y)']))).toBe('Follows x, y');
  });
});

describe('history in words (FR-HIS-01)', () => {
  const entry = (change: Partial<HistoryEntry>): HistoryEntry => ({
    id: 'x',
    at: '2026-12-21T00:00:00Z',
    action: 'column.masked',
    subject: 'crm.customers.email',
    by: { kind: 'person', id: 'x', name: 'Ada' },
    details: {},
    ...change,
  });

  it('has words for every action that our code writes', () => {
    const packages = new URL('../../../packages/db/', import.meta.url);
    const code = ['src/', 'migrations/']
      .flatMap((folder) =>
        readdirSync(new URL(folder, packages))
          .filter((name) => /\.(ts|sql)$/.test(name))
          .map((name) => new URL(folder + name, packages)),
      )
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    const about = 'source|column|object|slice|link|refresh|copy|token|role';
    const actions = [...code.matchAll(new RegExp(`'((?:${about})\\.[a-z_]+)'`, 'g'))];
    expect(actions.length).toBeGreaterThan(20);
    for (const [, action] of actions) expect(WORDS).toHaveProperty([action ?? '']);
  });

  it('says who, what and why', () => {
    const said = (change: Partial<HistoryEntry>) => {
      const { who, before, subject, after } = line(entry(change));
      return [who, before, subject, after].filter(Boolean).join(' ');
    };
    expect(said({ details: { to: { mask_kind: 'email' } } })).toBe(
      'Ada masked crm.customers.email with email',
    );
    expect(said({ action: 'column.kept', details: { to: { reason: 'Public' } } })).toBe(
      'Ada kept crm.customers.email “Public”',
    );
    expect(said({ action: 'refresh.requested', subject: 'shop', by: null })).toBe(
      'The schedule started a refresh of shop',
    );
    expect(said({ action: 'something.new', subject: 'x' })).toBe('Ada something.new x');
  });
});
