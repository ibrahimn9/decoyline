import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes: sessions, invitations and tokens. */
export const newSecret = (): string => randomBytes(32).toString('base64url');

/** Secrets are stored as hashes (NFR-SEC-02). They are random, so a fast hash is enough. */
export const hashOf = (secret: string): Buffer => createHash('sha256').update(secret).digest();

/** A token says what it is, so that a secret scanner can find one that was pasted somewhere. */
export const TOKEN_PREFIX = 'dl_';
export const newToken = (): string => `${TOKEN_PREFIX}${newSecret()}`;
