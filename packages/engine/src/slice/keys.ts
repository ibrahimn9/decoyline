/** A row's key: the text of its key columns, as PostgreSQL prints them from that row. */
export type RowKey = readonly string[];

/**
 * How the keys of a table are stored. `number` holds whole numbers in 8 bytes each, also keys of
 * several of them, `uuid` packs 36 characters in 16 bytes, `text` takes anything.
 */
export type KeyKind = 'number' | 'uuid' | 'text';

const CHUNK_BITS = 16;
const CHUNK = 1 << CHUNK_BITS;
const CHUNK_MASK = CHUNK - 1;

interface Numbers {
  length: number;
  byteLength: number;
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

  get bytes(): number {
    return this.#chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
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
  /** Memory it holds. */
  readonly bytes: number;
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

  get bytes(): number {
    return this.#values.bytes;
  }

  at(index: number): RowKey {
    return [String(this.#values.at(index))];
  }
}

/**
 * Keys of several whole numbers, such as `(order_id, line)`: each part in 8 bytes, one after
 * another. What `prepare` gives is used again for the next key, like `UuidStore`'s.
 */
class NumbersStore implements Store<Float64Array> {
  readonly #values = doubles();
  readonly #width: number;
  readonly #seed: number;
  readonly #prepared: Float64Array;

  constructor(width: number, seed: number) {
    this.#width = width;
    this.#seed = seed;
    this.#prepared = new Float64Array(width);
  }

  prepare(key: RowKey): Float64Array | null {
    if (key.length !== this.#width) return null;
    for (let i = 0; i < this.#width; i += 1) {
      const value = Number(key[i]);
      // Beyond 2^53, two different numbers would look the same.
      if (!Number.isSafeInteger(value)) return null;
      this.#prepared[i] = value;
    }
    return this.#prepared;
  }

  hash(values: Float64Array): number {
    let h = this.#seed;
    for (const value of values) h = this.#mixIn(h, value);
    return h;
  }

  hashAt(index: number): number {
    let h = this.#seed;
    const at = index * this.#width;
    for (let i = 0; i < this.#width; i += 1) h = this.#mixIn(h, this.#values.at(at + i));
    return h;
  }

  #mixIn(h: number, value: number): number {
    return mix(mix(h ^ (value % 4_294_967_296)) ^ Math.floor(value / 4_294_967_296));
  }

  equals(index: number, values: Float64Array): boolean {
    const at = index * this.#width;
    for (let i = 0; i < this.#width; i += 1) {
      if (this.#values.at(at + i) !== values[i]) return false;
    }
    return true;
  }

  push(values: Float64Array): void {
    for (const value of values) this.#values.push(value);
  }

  at(index: number): RowKey {
    const at = index * this.#width;
    return Array.from({ length: this.#width }, (_, i) => String(this.#values.at(at + i)));
  }

  get bytes(): number {
    return this.#values.bytes;
  }
}

const UUID_LENGTH = 36;
const HYPHEN = 45;
/** Two hex digits for each byte. */
const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'));
const hexOf = (word: number) =>
  `${HEX[word >>> 24] ?? ''}${HEX[(word >>> 16) & 255] ?? ''}${HEX[(word >>> 8) & 255] ?? ''}${HEX[word & 255] ?? ''}`;

/** The value of a lowercase hex digit, or -1. */
function digit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/**
 * A uuid as PostgreSQL prints it, in four 32-bit numbers one after another. What `prepare` gives
 * is used again for the next key: it is meant to be stored or looked up at once.
 */
class UuidStore implements Store<Uint32Array> {
  readonly #words = integers();
  readonly #seed: number;
  readonly #prepared = new Uint32Array(4);

  constructor(seed: number) {
    this.#seed = seed;
  }

  prepare(key: RowKey): Uint32Array | null {
    const text = key[0] ?? '';
    if (key.length !== 1 || text.length !== UUID_LENGTH) return null;
    const words = this.#prepared;
    let word = 0;
    let digits = 0;
    for (let i = 0; i < UUID_LENGTH; i += 1) {
      const code = text.charCodeAt(i);
      if (i === 8 || i === 13 || i === 18 || i === 23) {
        if (code !== HYPHEN) return null;
        continue;
      }
      const value = digit(code);
      if (value < 0) return null;
      word = word * 16 + value;
      digits += 1;
      if (digits % 8 === 0) {
        words[digits / 8 - 1] = word;
        word = 0;
      }
    }
    return words;
  }

  hash(words: Uint32Array): number {
    return this.#hashOf(words[0] ?? 0, words[1] ?? 0, words[2] ?? 0, words[3] ?? 0);
  }

  hashAt(index: number): number {
    const at = 4 * index;
    const words = this.#words;
    return this.#hashOf(words.at(at), words.at(at + 1), words.at(at + 2), words.at(at + 3));
  }

  #hashOf(a: number, b: number, c: number, d: number): number {
    return mix(mix(mix(mix(a ^ this.#seed) ^ b) ^ c) ^ d);
  }

  equals(index: number, words: Uint32Array): boolean {
    const at = 4 * index;
    return (
      this.#words.at(at) === words[0] &&
      this.#words.at(at + 1) === words[1] &&
      this.#words.at(at + 2) === words[2] &&
      this.#words.at(at + 3) === words[3]
    );
  }

  push(words: Uint32Array): void {
    for (const word of words) this.#words.push(word);
  }

  at(index: number): RowKey {
    const at = 4 * index;
    const [b, c] = [hexOf(this.#words.at(at + 1)), hexOf(this.#words.at(at + 2))];
    const [a, d] = [hexOf(this.#words.at(at)), hexOf(this.#words.at(at + 3))];
    return [`${a}-${b.slice(0, 4)}-${b.slice(4)}-${c.slice(0, 4)}-${c.slice(4)}${d}`];
  }

  get bytes(): number {
    return this.#words.bytes;
  }
}

const BLOCK_BYTES = 1 << 20;
const LENGTH_BYTES = 4;

/** Keys one after another in large blocks, each with its length in front. */
class BytesStore implements Store<Buffer> {
  readonly #width: number;
  readonly #seed: number;
  readonly #blocks: Buffer[] = [];
  #used = BLOCK_BYTES;
  readonly #blockOf = integers();
  readonly #offsetOf = integers();

  constructor(width: number, seed: number) {
    this.#width = width;
    this.#seed = seed;
  }

  prepare(key: RowKey): Buffer {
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

  get bytes(): number {
    const blocks = this.#blocks.reduce((sum, block) => sum + block.length, 0);
    return blocks + this.#blockOf.bytes + this.#offsetOf.bytes;
  }

  at(index: number): RowKey {
    const bytes = this.#bytesAt(index);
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

  get bytes(): number {
    return this.#slots.byteLength + this.store.bytes;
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
  /** Numbers or uuids, until a key comes that they can't hold. */
  #fixed: Index<unknown> | null;
  #bytes: Index<Buffer>;

  /** `seed` is secret, so that nobody can prepare keys that all land in one place. */
  constructor(kind: KeyKind, width: number, seed: number) {
    this.#width = width;
    this.#seed = seed;
    this.#fixed =
      kind === 'number'
        ? width === 1
          ? new Index(new NumberStore(seed))
          : new Index(new NumbersStore(width, seed))
        : kind === 'uuid'
          ? new Index(new UuidStore(seed))
          : null;
    this.#bytes = new Index(new BytesStore(width, seed));
  }

  get size(): number {
    return (this.#fixed ?? this.#bytes).size;
  }

  /** Memory the keys hold, with what finds them. */
  get bytes(): number {
    return (this.#fixed?.bytes ?? 0) + this.#bytes.bytes;
  }

  /** The new key's position, or -1 if it was there already. */
  add(key: RowKey): number {
    if (this.#fixed) {
      const prepared = this.#fixed.store.prepare(key);
      if (prepared !== null) return this.#fixed.add(prepared);
      this.#leaveFixed(this.#fixed);
    }
    return this.#bytes.add(this.#bytesOf(key));
  }

  /** The key's position, or -1. */
  find(key: RowKey): number {
    if (this.#fixed) {
      const prepared = this.#fixed.store.prepare(key);
      return prepared === null ? -1 : this.#fixed.find(prepared);
    }
    return this.#bytes.find(this.#bytesOf(key));
  }

  has(key: RowKey): boolean {
    return this.find(key) >= 0;
  }

  at(position: number): RowKey {
    return (this.#fixed ?? this.#bytes).store.at(position);
  }

  #bytesOf(key: RowKey): Buffer {
    const bytes = this.#bytes.store.prepare(key);
    if (!bytes) throw new Error('a key could not be stored');
    return bytes;
  }

  /**
   * A `bigint` beyond 2^53 arrived, or a uuid not written as PostgreSQL writes it: everything moves
   * to text, in the same order.
   */
  #leaveFixed(fixed: Index<unknown>): void {
    this.#bytes = new Index(new BytesStore(this.#width, this.#seed));
    for (let i = 0; i < fixed.size; i += 1) this.#bytes.add(this.#bytesOf(fixed.store.at(i)));
    this.#fixed = null;
  }
}

/** What is known of a kept row, in one byte. Owned: it brings its children too (BR-20, BR-21). */
export const OWNED = 1;
/** Its parents are kept already, through every link where the row says by itself which they are. */
export const TOLD = 2;

/** The rows kept in one table, and what is known of each. */
export class KeptRows {
  readonly keys: KeySet;
  readonly #states = new GrowingList(() => new Uint8Array(CHUNK));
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

  /** Memory these rows hold (NFR-PERF-03). */
  get bytes(): number {
    return this.keys.bytes + this.#states.bytes + this.#owned.bytes;
  }

  /** Whether the row is new here. A row kept before can still become owned. */
  add(key: RowKey, state = 0): boolean {
    const added = this.keys.add(key);
    if (added >= 0) this.#states.push(0);
    if (state !== 0) {
      const position = added >= 0 ? added : this.keys.find(key);
      const before = this.#states.at(position);
      if ((before | state) !== before) this.#states.set(position, before | state);
      if ((state & OWNED & ~before) !== 0) this.#owned.push(position);
    }
    return added >= 0;
  }

  owns(key: RowKey): boolean {
    const position = this.keys.find(key);
    return position >= 0 && (this.#states.at(position) & OWNED) !== 0;
  }

  /** Keys by position. `without` leaves out the rows of which any of this is known. */
  slice(from: number, to: number, without = 0): RowKey[] {
    const keys: RowKey[] = [];
    for (let i = from; i < Math.min(to, this.size); i += 1) {
      if ((this.#states.at(i) & without) === 0) keys.push(this.keys.at(i));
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
