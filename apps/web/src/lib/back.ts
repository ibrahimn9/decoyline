/** Only a path of ours: an address from elsewhere must not send anybody away after signing in. */
export const safeBack = (back: string | null): string =>
  back !== null && /^\/(?![/\\])/.test(back) ? back : '/';
