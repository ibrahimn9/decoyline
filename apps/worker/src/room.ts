import type { CopiesServer } from '@decoyline/engine/copies';

/** The copies server would run full (FR-CPY-07). */
export class NoRoomError extends Error {
  override readonly name = 'NoRoomError';
}

const GB = 1_000_000_000;
/** Of the disk, kept free. On a full one PostgreSQL stops, and can't even start again. */
const FREE = 0.1;
/** Often enough: nothing writes a tenth of the smallest disk allowed, 1 GB, in this time. */
const LOOK_EVERY_MS = 1_000;

const inGb = (bytes: number) => `${Math.max(0, bytes / GB).toFixed(1)} GB`;

type Server = Pick<CopiesServer, 'space'>;

/**
 * The disk of the copies server. PostgreSQL can't say how large it is, so whoever installs
 * Decoyline does (COPIES_DISK_GB). One object for the whole worker, and only one worker runs.
 */
export class Room {
  readonly #usable: number;
  readonly #reserved = new Set<{ bytes: number }>();

  constructor(diskBytes: number) {
    this.#usable = diskBytes * (1 - FREE);
  }

  /**
   * Keeps room for a database of about this size, and for what it adds to the transaction log
   * while it is made, until the answer is called. What it has written meanwhile counts twice:
   * better to refuse a little early than to fill the disk.
   */
  async reserve(server: Server, size: number): Promise<() => void> {
    // Before the first wait, so that two jobs can't both get the last free part.
    const others = [...this.#reserved].reduce((sum, other) => sum + other.bytes, 0);
    const mine = { bytes: size };
    this.#reserved.add(mine);
    const release = () => void this.#reserved.delete(mine);
    try {
      const { used, mostLog } = await server.space();
      mine.bytes = size + Math.min(size, mostLog);
      const left = this.#usable - others - used;
      if (left > 0 && mine.bytes <= left) return release;
      throw new NoRoomError(
        `The copies server has ${inGb(left)} left to use, and this needs about ${inGb(mine.bytes)}. Delete copies, or make the disk and COPIES_DISK_GB larger.`,
      );
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Calls `onFull` once when less than a tenth is free, whoever used it: an estimate can be wrong,
   * and developers write to their copies too. Until the answer is called.
   */
  watch(server: Server, onFull: (error: NoRoomError) => void): () => void {
    let isLooking = false;
    const stop = () => {
      clearInterval(timer);
    };
    const look = async () => {
      if (isLooking) return;
      isLooking = true;
      try {
        if ((await server.space()).used <= this.#usable) return;
        stop();
        onFull(
          new NoRoomError(
            'Stopped before the disk of the copies server was full. Delete copies, choose a smaller slice, or make the disk and COPIES_DISK_GB larger.',
          ),
        );
      } catch {
        // A server that is gone ends the work that uses it, with a better reason.
      } finally {
        isLooking = false;
      }
    };
    const timer = setInterval(() => void look(), LOOK_EVERY_MS);
    return stop;
  }
}
