export interface SoundPreferenceStorage {
  read: () => string | null;
  write: (value: string) => void;
}

/** This is a player preference, not permission to bypass browser autoplay. */
export class SoundPreferenceController {
  private soundEnabled = true;

  constructor(private readonly storage: SoundPreferenceStorage) {
    try { this.soundEnabled = storage.read() !== 'off'; }
    catch { /* Sound is the default; the browser still controls playback. */ }
  }

  get enabled(): boolean { return this.soundEnabled; }

  setEnabled(enabled: boolean): void {
    if (enabled === this.soundEnabled) return;
    this.soundEnabled = enabled;
    try { this.storage.write(enabled ? 'on' : 'off'); }
    catch { /* A private/blocked store still keeps this visit's choice. */ }
  }
}
