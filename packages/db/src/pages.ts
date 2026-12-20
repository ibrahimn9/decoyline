/** `?limit=&after=` (LLD 6 §1): ids are UUIDv7, so their order is the order of creation. */
export interface PageRequest {
  limit: number;
  after?: string | undefined;
}

export interface Page<T> {
  items: T[];
  next: string | null;
}

/** Rows were asked for with one more than the limit: that one says whether there is a next page. */
export function pageOf<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}
