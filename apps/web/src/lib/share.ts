/**
 * The slider of the slice: finer at the low end, where most teams are. Its positions 0 to 1000
 * stand for 0.1 % to 100 %, each step the same number of times more.
 */
export const LEAST = 0.1;
export const MOST = 100;
export const POSITIONS = 1000;

/** Steps a person can say aloud: 0.1, 0.2 … 1, 1.5, 2 … 10, 11 … 100. */
function tidy(share: number): number {
  const step = share < 1 ? 0.1 : share < 10 ? 0.5 : 1;
  return Math.min(MOST, Math.max(LEAST, Number((Math.round(share / step) * step).toFixed(1))));
}

export const shareAt = (position: number): number =>
  tidy(LEAST * (MOST / LEAST) ** (position / POSITIONS));

export const positionOf = (share: number): number =>
  Math.round((POSITIONS * Math.log(share / LEAST)) / Math.log(MOST / LEAST));

/** What somebody typed; null: not a share. Commas are fine. */
export function readShare(text: string): number | null {
  const share = Number(text.trim().replace(',', '.').replace(/\s*%$/, ''));
  return text.trim() !== '' && share >= LEAST && share <= MOST ? share : null;
}
