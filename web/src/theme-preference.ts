/** Presentation-only calendar and preferences; independent of puzzle release time. */
export const THEME_STORAGE_KEY = 'gs_theme_preference';
export const THEME_CHOICES = ['seasonal', 'original', 'halloween', 'winter', 'christmas'] as const;
export type ThemeChoice = typeof THEME_CHOICES[number];
export type ThemeId = Exclude<ThemeChoice, 'seasonal'>;
export interface ThemeState { readonly choice: ThemeChoice; readonly resolved: ThemeId; }

export const THEME_LABELS: Readonly<Record<ThemeId, string>> = Object.freeze({
  original: 'Original', halloween: 'Halloween', winter: 'Winter', christmas: 'Christmas',
});
export const THEME_BACKGROUNDS: Readonly<Record<ThemeId, string>> = Object.freeze({
  original: '#141917', halloween: '#19161f', winter: '#101C2C', christmas: '#14251F',
});

export function parseThemeChoice(value: unknown): ThemeChoice {
  // Preserve the earlier local preview's retired preference without another mode.
  if (value === 'new-year') return 'winter';
  return typeof value === 'string' && (THEME_CHOICES as readonly string[]).includes(value)
    ? value as ThemeChoice : 'seasonal';
}

/** The recurring editorial season uses UTC, including leap-day winter. */
export function seasonalTheme(now: Date): ThemeId {
  if (!Number.isFinite(now.getTime())) return 'original';
  const month = now.getUTCMonth(), day = now.getUTCDate();
  if (month === 9 || (month === 10 && day <= 12)) return 'halloween';
  // The January 2027 collection moves from the festive season to radio mysteries.
  if (now.getUTCFullYear() === 2027 && month === 0 && day >= 7 && day <= 29) return 'original';
  if (month === 11 || (month === 0 && day <= 6)) return 'christmas';
  if (month <= 1 || (month === 10 && day >= 13)) return 'winter';
  return 'original';
}

/** Parse only a real ISO calendar date before using a puzzle route for presentation. */
export function themeDate(puzzleId: string | undefined, fallback: Date): Date {
  if (!puzzleId || !/^20\d\d-\d\d-\d\d$/.test(puzzleId)) return fallback;
  const date = new Date(puzzleId + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(puzzleId) ? date : fallback;
}

export function puzzleIdFromUrl(url: URL): string | undefined {
  const permalink = /^\/transmission\/(20\d{2}-\d{2}-\d{2})$/.exec(url.pathname);
  return permalink ? permalink[1] : url.searchParams.get('puzzle') || undefined;
}

export function isThemeId(value: unknown): value is ThemeId {
  return typeof value === 'string' && Object.hasOwn(THEME_LABELS, value);
}

export interface ChallengeTheme { readonly puzzleId: string; readonly theme: ThemeId }

/** Links can suggest a skin for one dated puzzle. They never set a preference. */
export function challengeThemeFromUrl(url: URL): ChallengeTheme | undefined {
  const match = /^\/transmission\/(20\d{2}-\d{2}-\d{2})$/.exec(url.pathname);
  const values = url.searchParams.getAll('theme');
  if (!match || values.length !== 1 || !isThemeId(values[0])) return undefined;
  if (!Number.isFinite(themeDate(match[1], new Date(NaN)).getTime())) return undefined;
  return { puzzleId: match[1], theme: values[0] };
}

export function challengeThemeQuery(puzzleId: string, theme?: ThemeId): string {
  const date = themeDate(puzzleId, new Date(NaN));
  return isThemeId(theme) && Number.isFinite(date.getTime()) && theme !== seasonalTheme(date) ? '?theme=' + theme : '';
}

export function previewImagePath(puzzleId: string, theme?: ThemeId): string {
  const date = themeDate(puzzleId, new Date(NaN));
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid transmission date.');
  const appearance = isThemeId(theme) ? theme : seasonalTheme(date);
  return '/preview/' + puzzleId + '-' + appearance + '.png';
}

export function resolveTheme(choice: ThemeChoice, now: Date = new Date()): ThemeId {
  const safeChoice = parseThemeChoice(choice);
  return safeChoice === 'seasonal' ? seasonalTheme(now) : safeChoice;
}

interface ThemeDocument {
  documentElement: { setAttribute(name: string, value: string): void };
  querySelector(selector: string): { setAttribute(name: string, value: string): void } | null;
}

/** Whitelisted attributes only; this also runs in the small pre-paint entry. */
export function applyTheme(document: ThemeDocument, choice: ThemeChoice, resolved: ThemeId = resolveTheme(choice)): void {
  const safeChoice = parseThemeChoice(choice);
  const safeResolved = Object.hasOwn(THEME_BACKGROUNDS, resolved)
    ? resolved : resolveTheme(safeChoice);
  document.documentElement.setAttribute('data-theme-choice', safeChoice);
  document.documentElement.setAttribute('data-theme', safeResolved);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_BACKGROUNDS[safeResolved]);
}

export interface ThemePreferenceOptions {
  read(): string | null;
  write(value: string): void;
  puzzleId?: string;
  challengeTheme?: ChallengeTheme;
  getNow?(): Date;
  onChange?(state: ThemeState): void;
}

export interface ThemeLifecycleOptions {
  document: EventTarget;
  window: EventTarget;
  setTimeout?(callback: () => void, delay: number): unknown;
  clearTimeout?(handle: unknown): void;
  /** Supply window.localStorage when accessible to ignore sessionStorage events. */
  storageArea?: Storage | null;
}

/** A manual override stays in memory even when browser storage is unavailable. */
export class ThemePreferenceController {
  private preference: ThemeChoice = 'seasonal';
  private theme: ThemeId;
  private puzzleId: string | undefined;
  private challenge: ChallengeTheme | undefined;
  private disposed = false;
  private readonly disposers = new Set<() => void>();

  constructor(private readonly options: ThemePreferenceOptions) {
    this.puzzleId = options.puzzleId;
    this.challenge = options.challengeTheme;
    try { this.preference = parseThemeChoice(options.read()); } catch { /* Default remains usable. */ }
    this.theme = this.preference === 'seasonal' ? this.automatic : this.preference;
  }

  get current(): ThemeChoice { return this.preference; }
  get resolved(): ThemeId { return this.theme; }
  get season(): ThemeId { return seasonalTheme(themeDate(this.puzzleId, this.now())); }
  get automatic(): ThemeId { return this.challengeThemeFor(this.puzzleId) ?? this.season; }

  challengeThemeFor(id: string | undefined): ThemeId | undefined {
    return this.challenge && this.challenge.puzzleId === id ? this.challenge.theme : undefined;
  }

  setPuzzle(id: string | undefined, challenge?: ChallengeTheme): void {
    this.puzzleId = id;
    this.challenge = challenge?.puzzleId === id ? challenge : undefined;
    this.refresh();
  }

  private now(): Date {
    try { return this.options.getNow?.() ?? new Date(); } catch { return new Date(NaN); }
  }

  private update(choice: ThemeChoice): void {
    if (this.disposed) return;
    const resolved = choice === 'seasonal' ? this.automatic : choice;
    if (choice === this.preference && resolved === this.theme) return;
    this.preference = choice;
    this.theme = resolved;
    this.options.onChange?.(Object.freeze({ choice, resolved }));
  }

  set(value: ThemeChoice): void {
    if (this.disposed) return;
    const choice = parseThemeChoice(value), changed = choice !== this.preference;
    // Update before writing so a failed write never rolls back the visit's choice.
    this.update(choice);
    if (changed) try { this.options.write(choice); } catch { /* Retain the in-memory choice. */ }
  }

  refresh(): void { this.update(this.preference); }

  /** Storage events already represent a persisted choice: do not echo a write. */
  acceptStored(value: string | null): void { this.update(parseThemeChoice(value)); }

  attachLifecycle(environment: ThemeLifecycleOptions): () => void {
    if (this.disposed) return () => {};
    const schedule = environment.setTimeout ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
    const cancel = environment.clearTimeout ?? (handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    let timer: unknown, connected = true, timerGeneration = 0;
    const arm = () => {
      if (!connected || this.disposed) return;
      if (timer !== undefined) cancel(timer);
      const now = this.now(), stamp = now.getTime();
      const midnight = new Date(stamp);
      const next = midnight.setUTCHours(24, 0, 0, 0);
      const delay = Number.isFinite(stamp) ? Math.max(1_000, Math.min(86_400_000, next - stamp)) : 86_400_000;
      const generation = ++timerGeneration;
      timer = schedule(() => {
        // A cancelled timeout may already be queued when a page wakes up.
        if (!connected || this.disposed || generation !== timerGeneration) return;
        timer = undefined;
        this.refresh();
        arm();
      }, delay);
    };
    const refresh = () => { if (connected) { this.refresh(); arm(); } };
    const storage = (event: Event) => {
      const change = event as StorageEvent;
      if (!connected || (change.key !== THEME_STORAGE_KEY && change.key !== null)) return;
      if (environment.storageArea && change.storageArea && change.storageArea !== environment.storageArea) return;
      this.acceptStored(change.key === null ? null : change.newValue);
      arm();
    };
    environment.document.addEventListener('visibilitychange', refresh);
    environment.window.addEventListener('pageshow', refresh);
    environment.window.addEventListener('focus', refresh);
    environment.window.addEventListener('storage', storage);
    const disconnect = () => {
      if (!connected) return;
      connected = false;
      timerGeneration++;
      if (timer !== undefined) cancel(timer);
      timer = undefined;
      environment.document.removeEventListener('visibilitychange', refresh);
      environment.window.removeEventListener('pageshow', refresh);
      environment.window.removeEventListener('focus', refresh);
      environment.window.removeEventListener('storage', storage);
      this.disposers.delete(disconnect);
    };
    this.disposers.add(disconnect);
    arm();
    return disconnect;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const disconnect of this.disposers) disconnect();
  }
}

export function attachThemeLifecycle(controller: ThemePreferenceController, environment: ThemeLifecycleOptions): () => void {
  return controller.attachLifecycle(environment);
}
