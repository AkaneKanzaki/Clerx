/** Dark/light theme, persisted per browser, defaults to the OS preference. */

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'si-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

function storedTheme(): Theme | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === 'dark' || raw === 'light' ? raw : null;
  } catch {
    return null;
  }
}

export function readTheme(): Theme {
  const stored = storedTheme();
  if (stored) return stored;
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
}

/** Applies a theme to `<html data-theme>` and optionally persists it. */
export function applyTheme(theme: Theme, persist = true): void {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  if (!persist) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // storage blocked; theme still applies for this page
  }
}

export function toggleTheme(): Theme {
  const next: Theme = readTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  window.dispatchEvent(new CustomEvent<Theme>('si:theme', { detail: next }));
  return next;
}

/**
 * Applies the current theme before paint and keeps following the OS while the
 * user has not picked one. Returns a cleanup function.
 */
export function initTheme(): () => void {
  applyTheme(readTheme(), false);
  const media = window.matchMedia(DARK_QUERY);
  const onSystemChange = () => {
    if (!storedTheme()) applyTheme(readTheme(), false);
  };
  media.addEventListener('change', onSystemChange);
  return () => media.removeEventListener('change', onSystemChange);
}
