/** A row's key: the text of its key columns, as PostgreSQL prints them from that row. */
export type RowKey = readonly string[];

/**
 * How the keys of a table are stored. `number` holds whole numbers in 8 bytes, `uuid` packs 36
 * characters in 16 bytes, `text` takes anything.
 */
export type KeyKind = 'number' | 'uuid' | 'text';

const CHUNK_BITS = 16;
const CHUNK = 1 << CHUNK_BITS;
const CHUNK_MASK = CHUNK - 1;

interface Numbers {
  length: number;
  [index: number]: number;
}

/** A list of numbers that grows without copying what it has. */
class GrowingList {
  readonly #make: () => Numbers;
  readonly #chunks: Numbers[] = [];
  length = 0;

  constructor(make: () => Numbers) {
    this.#make = make;
  }

  push(value: number): void {
    if ((this.length & CHUNK_MASK) === 0) this.#chunks.push(this.#make());
    const chunk = this.#chunks[this.length >>> CHUNK_BITS];
    if (chunk) chunk[this.length & CHUNK_MASK] = value;
    this.length += 1;
  }

  at(index: number): number {
    return this.#chunks[index >>> CHUNK_BITS]?.[index & CHUNK_MASK] ?? 0;
  }

  set(index: number, value: number): void {
    const chunk = this.#chunks[index >>> CHUNK_BITS];
    if (chunk) chunk[index & CHUNK_MASK] = value;
  }
}

const doubles = () => new GrowingList(() => new Float64Array(CHUNK));
const integers = () => new GrowingList(() => new Uint32Array(CHUNK));

/** Keeps keys in the order they arrive. `prepare` turns a key into what the other methods take. */
interface Store<T> {
  /** Null when this store can't hold the key. */
  prepare(key: RowKey): T | null;
  hash(prepared: T): number;
  hashAt(index: number): number;
  equals(index: number, prepared: T): boolean;
  push(prepared: T): void;
  at(index: number): RowKey;
}

/** The last step of MurmurHash3: every bit of the input changes every bit of the result. */
function mix(value: number): number {
  let h = value;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

class NumberStore implements Store<number> {
  readonly #values = doubles();
  readonly #seed: number;

  constructor(seed: number) {
    this.#seed = seed;
  }

  prepare(key: RowKey): number | null {
    const value = Number(key[0]);
    // Beyond 2^53, two different numbers would look the same.
    return Number.isSafeInteger(value) ? value : null;
  }

  hash(value: number): number {
    return mix(mix((value % 4_294_967_296) ^ this.#seed) ^ Math.floor(value / 4_294_967_296));
  }

  hashAt(index: number): number {
    return this.hash(this.#values.at(index));
  }

  equals(index: number, value: number): boolean {
    return this.#values.at(index) === value;
  }

  push(value: number): void {
    this.#values.push(value);
  }

  at(index: number): RowKey {
    return [String(this.#values.at(index))];
  }
}

const BLOCK_BYTES = 1 << 20;
const LENGTH_BYTES = 4;

/** Keys one after another in large blocks, each with its length in front. */
class BytesStore implements Store<Buffer> {
  readonly #kind: 'uuid' | 'text';
  readonly #width: number;
  readonly #seed: number;
  readonly #blocks: Buffer[] = [];
  #used = BLOCK_BYTES;
  readonly #blockOf = integers();
  readonly #offsetOf = integers();

  constructor(kind: 'uuid' | 'text', width: number, seed: number) {
    this.#kind = kind;
    this.#width = width;
    this.#seed = seed;
  }

  prepare(key: RowKey): Buffer {
    if (this.#kind === 'uuid') return Buffer.from((key[0] ?? '').replaceAll('-', ''), 'hex');
    if (this.#width === 1) return Buffer.from(key[0] ?? '', 'utf8');
    // The length of each part keeps ('a', 'bc') apart from ('ab', 'c').
    return Buffer.concat(
      key.flatMap((part) => {
        const bytes = Buffer.from(part, 'utf8');
        const length = Buffer.alloc(LENGTH_BYTES);
        length.writeUInt32LE(bytes.length);
        return [length, bytes];
      }),
    );
  }

  hash(bytes: Buffer): number {
    let h = (0x811c9dc5 ^ this.#seed) >>> 0;
    for (const byte of bytes) h = Math.imul(h ^ byte, 0x01000193);
    return mix(h);
  }

  hashAt(index: number): number {
    return this.hash(this.#bytesAt(index));
  }

  equals(index: number, bytes: Buffer): boolean {
    return this.#bytesAt(index).equals(bytes);
  }

  push(bytes: Buffer): void {
    const size = LENGTH_BYTES + bytes.length;
    if (this.#used + size > (this.#blocks.at(-1)?.length ?? 0)) {
      this.#blocks.push(Buffer.allocUnsafeSlow(Math.max(BLOCK_BYTES, size)));
      this.#used = 0;
    }
    const block = this.#blocks.at(-1);
    block?.writeUInt32LE(bytes.length, this.#used);
    block?.set(bytes, this.#used + LENGTH_BYTES);
    this.#blockOf.push(this.#blocks.length - 1);
    this.#offsetOf.push(this.#used);
    this.#used += size;
  }

  at(index: number): RowKey {
    const bytes = this.#bytesAt(index);
    if (this.#kind === 'uuid') return [uuidText(bytes)];
    if (this.#width === 1) return [bytes.toString('utf8')];
    const parts: string[] = [];
    for (let at = 0; at < bytes.length;) {
      const start = at + LENGTH_BYTES;
      at = start + bytes.readUInt32LE(at);
      parts.push(bytes.toString('utf8', start, at));
    }
    return parts;
  }

  #bytesAt(index: number): Buffer {
    const block = this.#blocks[this.#blockOf.at(index)] ?? Buffer.alloc(LENGTH_BYTES);
    const start = this.#offsetOf.at(index);
    const length = block.readUInt32LE(start);
    return block.subarray(start + LENGTH_BYTES, start + LENGTH_BYTES + length);
  }
}

const uuidText = (bytes: Buffer): string =>
  bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

/**
 * Finds a key by its hash: an open-addressing table that holds only the position of each key in the
 * store, so it costs 6 to 12 bytes for each.
 */
class Index<T> {
  readonly store: Store<T>;
  size = 0;
  #slots = new Uint32Array(64);

  constructor(store: Store<T>) {
    this.store = store;
  }

  find(prepared: T): number {
    const slot = this.#slots[this.#slotFor(prepared)] ?? 0;
    return slot - 1;
  }

  /** The new key's position, or -1 if it was there already. */
  add(prepared: T): number {
    if (this.size * 3 >= this.#slots.length * 2) this.#grow();
    const at = this.#slotFor(prepared);
    if (this.#slots[at] !== 0) return -1;
    this.store.push(prepared);
    this.size += 1;
    this.#slots[at] = this.size;
    return this.size - 1;
  }

  /** The slot that holds this key, or the empty one where it would go. */
  #slotFor(prepared: T): number {
    const mask = this.#slots.length - 1;
    for (let at = this.store.hash(prepared) & mask; ; at = (at + 1) & mask) {
      const slot = this.#slots[at] ?? 0;
      if (slot === 0 || this.store.equals(slot - 1, prepared)) return at;
    }
  }

  #grow(): void {
    const slots = new Uint32Array(this.#slots.length * 2);
    const mask = slots.length - 1;
    for (let index = 0; index < this.size; index += 1) {
      let at = this.store.hashAt(index) & mask;
      while (slots[at] !== 0) at = (at + 1) & mask;
      slots[at] = index + 1;
    }
    this.#slots = slots;
  }
}

/**
 * The keys chosen in one table, in the order they were added. Positions never change, so "what is
 * new since last time" is a range. Keys can be personal: they stay here, in memory (ADR-004).
 */
export class KeySet {
  readonly #width: number;
  readonly #seed: number;
  #numbers: Index<number> | null;
  #bytes: Index<Buffer>;

  /** `seed` is secret, so that nobody can prepare keys that all land in one place. */
  constructor(kind: KeyKind, width: number, seed: number) {
    this.#width = width;
    this.#seed = seed;
    this.#numbers = kind === 'number' ? new Index(new NumberStore(seed)) : null;
    this.#bytes = new Index(new BytesStore(kind === 'uuid' ? 'uuid' : 'text', width, seed));
  }

  get size(): number {
    return (this.#numbers ?? this.#bytes).size;
  }

  /** The new key's position, or -1 if it was there already. */
  add(key: RowKey): number {
    if (this.#numbers) {
      const prepared = this.#numbers.store.prepare(key);
      if (prepared !== null) return this.#numbers.add(prepared);
      this.#leaveNumbers(this.#numbers);
    }
    return this.#bytes.add(this.#bytesOf(key));
  }

  /** The key's position, or -1. */
  find(key: RowKey): number {
    if (this.#numbers) {
      const prepared = this.#numbers.store.prepare(key);
      return prepared === null ? -1 : this.#numbers.find(prepared);
    }
    return this.#bytes.find(this.#bytesOf(key));
  }

  has(key: RowKey): boolean {
    return this.find(key) >= 0;
  }

  at(position: number): RowKey {
    return (this.#numbers ?? this.#bytes).store.at(position);
  }

  #bytesOf(key: RowKey): Buffer {
    const bytes = this.#bytes.store.prepare(key);
    if (!bytes) throw new Error('a key could not be stored');
    return bytes;
  }

  /** A `bigint` beyond 2^53 arrived: everything moves to text, in the same order. */
  #leaveNumbers(numbers: Index<number>): void {
    this.#bytes = new Index(new BytesStore('text', this.#width, this.#seed));
    for (let i = 0; i < numbers.size; i += 1) this.#bytes.add(this.#bytesOf(numbers.store.at(i)));
    this.#numbers = null;
  }
}

/** The rows kept in one table, and which of them are owned (BR-20, BR-21). */
export class KeptRows {
  readonly keys: KeySet;
  readonly #isOwned = new GrowingList(() => new Uint8Array(CHUNK));
  /** Positions of the owned rows, in the order they became owned. */
  readonly #owned = integers();

  constructor(kind: KeyKind, width: number, seed: number) {
    this.keys = new KeySet(kind, width, seed);
  }

  get size(): number {
    return this.keys.size;
  }

  get ownedSize(): number {
    return this.#owned.length;
  }

  /** Whether the row is new here. A row kept before can still become owned. */
  add(key: RowKey, owned: boolean): boolean {
    const added = this.keys.add(key);
    if (added >= 0) this.#isOwned.push(0);
    if (owned) {
      const position = added >= 0 ? added : this.keys.find(key);
      if (this.#isOwned.at(position) === 0) {
        this.#isOwned.set(position, 1);
        this.#owned.push(position);
      }
    }
    return added >= 0;
  }

  owns(key: RowKey): boolean {
    const position = this.keys.find(key);
    return position >= 0 && this.#isOwned.at(position) === 1;
  }

  /** Keys by position. `unowned` leaves out those that are owned now. */
  slice(from: number, to: number, unowned = false): RowKey[] {
    const keys: RowKey[] = [];
    for (let i = from; i < Math.min(to, this.size); i += 1) {
      if (!unowned || this.#isOwned.at(i) === 0) keys.push(this.keys.at(i));
    }
    return keys;
  }

  /** Owned keys, in the order they became owned. */
  sliceOwned(from: number, to: number): RowKey[] {
    const keys: RowKey[] = [];
    for (let i = from; i < Math.min(to, this.#owned.length); i += 1) {
      keys.push(this.keys.at(this.#owned.at(i)));
    }
    return keys;
  }
}
