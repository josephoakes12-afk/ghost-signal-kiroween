// First-visit invitation policy. Browser surfaces and persistence are injected;
// daily saves and the initial progress snapshot remain the caller's concern.
export type WelcomeRoute = 'daily' | 'past-games' | 'how-to-play';
export interface WelcomeVisitOptions {
  initialRoute: WelcomeRoute;
  /** Capture before the reception autosave creates a received progress row. */
  existingProgress: boolean;
  returningSession: boolean;
  readSeen: () => boolean;
  writeSeen: () => void;
}

export const WELCOME_COOKIE_MAX_AGE = 180 * 24 * 60 * 60;

export function hasWelcomeCookie(cookieHeader: string): boolean {
  return cookieHeader.split(';').some(cookie => {
    const separator = cookie.indexOf('=');
    return separator >= 0 && cookie.slice(0, separator).trim() === 'gs_welcome_seen'
      && cookie.slice(separator + 1).trim() === '1';
  });
}

/** Preference only: no session identifiers or other cookie values are read. */
export function welcomeCookie(secure = true): string {
  return `gs_welcome_seen=1; Path=/; Max-Age=${WELCOME_COOKIE_MAX_AGE}; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * One invitation opportunity for the initial route, after its initial opening.
 * Return values request a dialog; this policy never opens or focuses anything.
 * Persistence failures retain suppression in memory for this controller's life.
 */
export class WelcomeVisit {
  private state: 'waiting' | 'deferred' | 'offered' | 'remembered' | 'ineligible';
  private seen = false;

  constructor(private readonly options: WelcomeVisitOptions) {
    try { this.seen = options.readSeen() === true; } catch { /* Current-visit memory remains usable. */ }
    this.state = !this.seen && options.initialRoute === 'daily'
      && !options.existingProgress && !options.returningSession ? 'waiting' : 'ineligible';
    // A person already playing, or explicitly opening the guide, has no need
    // for a later first-visit invitation even if the preference was absent.
    if (options.initialRoute === 'how-to-play' || options.existingProgress || options.returningSession) this.remember();
  }

  settled({ visible, replay = false }: { visible: boolean; replay?: boolean }): boolean {
    if (replay) { this.suppress(); return false; }
    if (this.state !== 'waiting' && this.state !== 'deferred') return false;
    if (!visible) { this.state = 'deferred'; return false; }
    this.state = 'offered';
    return true;
  }

  visibilityChanged(visible: boolean): boolean {
    if (!visible || this.state !== 'deferred') return false;
    this.state = 'offered';
    return true;
  }

  /** Either choice, Close, Escape, or a direct guide entry consumes the offer. */
  remember(): void {
    this.state = 'remembered';
    if (this.seen) return;
    this.seen = true;
    try { this.options.writeSeen(); } catch { /* Keep the in-memory marker. */ }
  }

  /** Navigation, typing or replay intent before presentation consumes it too. */
  suppress(): void { this.remember(); }
}
