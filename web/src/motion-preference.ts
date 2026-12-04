// Presentation preference only. Sound remains an explicit opt-in each visit.
export type MotionPreference = 'system' | 'reduced';

export interface MotionPreferenceStorage {
  read: () => string | null;
  write: (value: string) => void;
}

/** A manual reduction can add to the device preference, never override it. */
export function shouldReduceMotion(preference: MotionPreference, systemReduced: boolean): boolean {
  return preference === 'reduced' || systemReduced;
}

/** Browser chrome and on-screen keyboards can resize a touch viewport without moving its columns. */
export function isTouchHeightResize(view: Window, previousWidth: number, currentWidth: number): boolean {
  return previousWidth === currentWidth && (view.navigator.maxTouchPoints > 0 || view.matchMedia('(pointer: coarse)').matches);
}

/** Storage is optional in practice: unavailable storage keeps a visit usable. */
export class MotionPreferenceController {
  private preference: MotionPreference = 'system';

  constructor(private readonly storage: MotionPreferenceStorage) {
    try {
      if (storage.read() === 'reduced') this.preference = 'reduced';
    } catch { /* The device setting is the safe default. */ }
  }

  get current(): MotionPreference { return this.preference; }

  set(preference: MotionPreference): void {
    if (preference === this.preference) return;
    this.preference = preference;
    try { this.storage.write(preference); } catch { /* Retain this visit's choice. */ }
  }
}
