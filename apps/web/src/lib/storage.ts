/** Small choices of this browser. Storage can be blocked, and then nothing is remembered. */
export function remember(name: 'theme' | 'source', value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(`decoyline.${name}`);
    else localStorage.setItem(`decoyline.${name}`, value);
  } catch {
    // Nothing depends on it.
  }
}

export function recall(name: 'theme' | 'source'): string | null {
  try {
    return localStorage.getItem(`decoyline.${name}`);
  } catch {
    return null;
  }
}
