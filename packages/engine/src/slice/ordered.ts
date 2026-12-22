/** One question to the source: what comes back in parts, each with what it changes. */
export type Work = () => AsyncIterable<Effect>;
export type Effect = () => void;

/** Parts of an answer held while an earlier question is still being answered. */
const HELD = 16;
/** Questions begun ahead of the one whose answer counts now, for each lane. */
const AHEAD = 2;

/** A question on its way, and the parts of its answer that nobody took yet. */
class Answer {
  readonly #parts: Effect[] = [];
  #ended = false;
  #failure: { error: unknown } | null = null;
  #changed: (() => void)[] = [];

  readonly #change = () => {
    const waiting = this.#changed;
    this.#changed = [];
    for (const wake of waiting) wake();
  };
  readonly #untilChanged = () =>
    new Promise<void>((resolve) => {
      this.#changed.push(resolve);
    });

  /** Reads the whole answer, but never far ahead of what is taken. */
  async read(work: Work, isStopped: () => boolean): Promise<void> {
    try {
      for await (const part of work()) {
        this.#parts.push(part);
        this.#change();
        while (this.#parts.length >= HELD && !isStopped()) await this.#untilChanged();
        if (isStopped()) break;
      }
    } catch (error) {
      this.#failure = { error: error ?? new Error('the question failed') };
    }
    this.#ended = true;
    this.#change();
  }

  /** The next part; null when there is none left. */
  async take(): Promise<Effect | null> {
    for (;;) {
      const part = this.#parts.shift();
      if (part) {
        this.#change();
        return part;
      }
      if (this.#failure !== null) throw this.#failure.error;
      if (this.#ended) return null;
      await this.#untilChanged();
    }
  }

  stop(): void {
    this.#change();
  }
}

/**
 * Asks several questions at once, and lets their answers count in the order of the questions. So
 * the result is the same with one lane or with ten, however long each answer takes.
 *
 * `more` is asked for new questions after every part that counted. It learns whether nothing else
 * is left to do.
 */
export async function inOrder(
  lanes: number,
  more: (isIdle: boolean) => readonly Work[],
): Promise<void> {
  const waiting: Work[] = [];
  const begun: Answer[] = [];
  const reading = new Set<Promise<void>>();
  let stopped = false;
  const begin = () => {
    while (!stopped && reading.size < lanes && begun.length < AHEAD * lanes) {
      const work = waiting.shift();
      if (!work) return;
      const answer = new Answer();
      begun.push(answer);
      const read = answer
        .read(work, () => stopped)
        .then(() => {
          reading.delete(read);
          begin();
        });
      reading.add(read);
    }
  };
  try {
    for (;;) {
      waiting.push(...more(begun.length === 0 && waiting.length === 0));
      begin();
      const [first] = begun;
      if (!first) return;
      const effect = await first.take();
      if (effect) effect();
      else begun.shift();
    }
  } finally {
    stopped = true;
    for (const answer of begun) answer.stop();
    await Promise.all(reading);
  }
}
