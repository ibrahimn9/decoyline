import type { CopiesServer } from '@decoyline/engine/copies';

/** The copies server would run full (FR-CPY-07). */
export class NoRoomError extends Error {
  override readonly name = 'NoRoomError';
}

const GB = 1_000_000_000;
/** Of the disk, kept free: PostgreSQL stops working on a full one. */
const FREE = 0.1;

const inGb = (bytes: number) => `${Math.max(0, bytes / GB).toFixed(1)} GB`;

/**
 * Refuses what would leave less than a tenth of the disk free. PostgreSQL can't say how large the
 * disk is, so whoever installs Decoyline does (COPIES_DISK_GB).
 */
export async function requireRoom(
  server: Pick<CopiesServer, 'usedBytes'>,
  diskBytes: number,
  needed: number,
): Promise<void> {
  const used = await server.usedBytes();
  const usable = diskBytes * (1 - FREE);
  if (used + needed <= usable && used < usable) return;
  throw new NoRoomError(
    `The copies server has ${inGb(usable - used)} left to use, and this needs about ${inGb(needed)}. Delete copies, or make the disk and COPIES_DISK_GB larger.`,
  );
}
