import sodium from 'libsodium-wrappers';

/** Where a password may be sent. Part of what is sealed (ADR-018). */
export interface SealedAddress {
  host: string;
  port: number;
  database: string;
  username: string;
  tlsMode: string;
  /** The certificate that vouches for the server's, when it isn't a public one. */
  tlsAuthority: string | null;
}

/** Every field, always in the same order, so that two addresses compare as text. */
export const addressText = (address: SealedAddress): string =>
  JSON.stringify([
    address.host,
    address.port,
    address.database,
    address.username,
    address.tlsMode,
    address.tlsAuthority,
  ]);

/** Only the worker can open the result: the public key can't (ADR-011). */
export async function seal(publicKey: Uint8Array, content: object): Promise<Buffer> {
  await sodium.ready;
  return Buffer.from(sodium.crypto_box_seal(JSON.stringify(content), publicKey));
}

/** Whose rows these are. Part of what is sealed, so they can't be moved to another table. */
export interface SealedRowsPlace {
  sourceId: string;
  tableId: string;
}

/** Seals the keys of rows a slice always includes: they can be personal (FR-SLC-02). */
export const sealRowKeys = (
  publicKey: Uint8Array,
  keys: readonly (readonly string[])[],
  { sourceId, tableId }: SealedRowsPlace,
): Promise<Buffer> =>
  seal(publicKey, { is: 'rows to always include', source: sourceId, table: tableId, keys });

/**
 * Seals a source's password together with its address. Whoever can write to our database, or takes
 * over the API, can't point the same password at another server (ADR-018).
 */
export const sealPassword = (
  publicKey: Uint8Array,
  password: string,
  address: SealedAddress,
): Promise<Buffer> =>
  seal(publicKey, { is: 'source password', password, address: addressText(address) });
