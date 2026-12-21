// Runs before the first paint, so a chosen theme never flashes. The page's policy allows no
// inline script, which is why this is a file.
try {
  const theme = localStorage.getItem('decoyline.theme');
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
} catch {
  // Storage can be blocked: the system's theme applies.
}
