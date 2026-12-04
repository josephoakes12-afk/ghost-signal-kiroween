// Blocking, small browser entry: establish the remembered palette before CSS paints.
import {applyTheme, challengeThemeFromUrl, parseThemeChoice, puzzleIdFromUrl, resolveTheme, themeDate, THEME_STORAGE_KEY} from './theme-preference.js';

if (typeof document !== 'undefined') {
  let saved: string | null = null;
  try { saved = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* Restricted storage uses the season. */ }
  const choice = parseThemeChoice(saved);
  const url = new URL(location.href);
  const date = themeDate(puzzleIdFromUrl(url), new Date());
  const resolved = choice === 'seasonal' ? challengeThemeFromUrl(url)?.theme : undefined;
  applyTheme(document, choice, resolved ?? resolveTheme(choice, date));
  // Only the playable template has an asynchronous station to open. If its
  // module fails (or takes unusually long), leave the public guide accessible.
  const root = document.documentElement;
  if (root.hasAttribute('data-game-template')) {
    root.dataset.stationStartup = 'pending';
    const indicator = window.setTimeout(() => {
      if (root.dataset.stationStartup === 'pending') root.dataset.stationTuning = '';
    }, 500);
    const showFallback = () => {
      clearTimeout(deadline);
      clearTimeout(indicator);
      window.removeEventListener('error', onError, true);
      delete root.dataset.stationTuning;
      if (root.dataset.stationStartup === 'pending') root.dataset.stationStartup = 'fallback';
    };
    const onError = (event: Event) => {
      if (event instanceof ErrorEvent || (event.target instanceof HTMLScriptElement && event.target.type === 'module')) showFallback();
    };
    const deadline = window.setTimeout(showFallback, 8000);
    window.addEventListener('error', onError, true);
  }
}
