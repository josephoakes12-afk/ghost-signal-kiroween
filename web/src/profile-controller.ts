import { CommunityClient, CommunityClientError, type StationProfile } from './community-client.js';
import { AccountClient, AccountClientError, needsAccountSignIn, type AccountDataExport, type AccountDeletionOutcome } from './account-client.js';
import { weeklySignals } from './community-controller.js';
import { renderPlayerAvatar } from './themed-player-avatar.js';

export interface ProfileOptions {
  client?: CommunityClient;
  accountClient?: AccountClient;
  getAccountKey?: () => string | null;
  isActive?: () => boolean;
  /** Scheduling hint only; never used to establish the profile's identity. */
  isKnownMember?: () => boolean;
  beforeLoad?: () => Promise<void>;
  onAccountAction?: (mode: 'login' | 'signup') => Promise<void>;
  onPasswordAction?: () => Promise<void>;
  onSignOutAction?: () => Promise<void>;
  onAccountDeleted?: (outcome:AccountDeletionOutcome) => void | Promise<void>;
  downloadData?: (data: AccountDataExport) => void;
  // A trusted callback hands off to a separate, mutation-gated account page.
  signOutNavigates?: boolean;
  onProfileChanged?: (profile: StationProfile) => void;
  notify?: (text: string, kind?: 'info' | 'success' | 'error') => void;
  /** Resolve only obsolete display-name validation, never account-data notices. */
  dismissNotice?: (text: string) => void;
}

const profileErrors: Readonly<Record<string, string>> = {
  INVALID_STATION_NAME: 'Use 3–20 letters, numbers, spaces, underscores or hyphens. Avoid offensive or official-looking names.',
  NAME_UNAVAILABLE: 'That display name is already in use. Try another.',
  NAME_RATE_LIMIT: 'You’ve changed your display name a few times. Please try again tomorrow.',
  SESSION_REQUIRED: 'Your saved session could not be found. Reload the page to reconnect.',
  ACCOUNT_SESSION_REQUIRED: 'Sign in again to reconnect your profile.',
  PLAYER_CHANGED: 'Your profile changed in another tab. Reload the page to reconnect.',
  RATE_LIMITED: 'Please wait a moment before loading your profile again.',
  NETWORK_ERROR: 'Your profile could not be reached. Please try again.',
  INVALID_RESPONSE: 'Your profile returned an unreadable update. Please try again.',
};

/** Member-only statistics and display-name editing, independent of the board. */
export class ProfileController {
  private readonly client: CommunityClient;
  private readonly accountClient: AccountClient;
  private readonly form: HTMLFormElement;
  private readonly name: HTMLInputElement;
  private readonly save: HTMLButtonElement;
  private readonly nameDescription: string | null;
  private profile: StationProfile | null = null;
  private accountEnabled = false;
  private accountConfigurationDeferred = false;
  private generation = 0;
  private readAbort: AbortController | null = null;
  private writeAbort: AbortController | null = null;
  private writing = false;
  private actionPending = false;
  private actionToken = 0;
  private dataAction: 'export' | 'delete' | null = null;
  private profileAccountKey: string | null = null;
  private validationNotice = '';

  constructor(private readonly surface: HTMLElement, private readonly options: ProfileOptions = {}) {
    this.client = options.client ?? new CommunityClient();
    this.accountClient = options.accountClient ?? new AccountClient();
    this.form = this.node('profile-name-form'); this.name = this.node('profile-name');
    this.save = this.node('profile-name-save');
    this.nameDescription = this.name.getAttribute('aria-describedby');
    this.form.noValidate = true;
    this.form.addEventListener('submit', event => { event.preventDefault(); void this.saveName(); });
    this.name.addEventListener('input', () => {
      this.clearValidationNotice();
      this.name.removeAttribute('aria-invalid'); this.node('profile-name-status').textContent = '';
      const status = this.node('profile-name-status');
      status.classList.remove('sr-only'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      if (this.nameDescription) this.name.setAttribute('aria-describedby', this.nameDescription);
      else this.name.removeAttribute('aria-describedby');
      this.previewAvatar();
    });
    this.node('profile-retry').addEventListener('click', () => { void this.refresh(); });
    this.node('profile-signin').addEventListener('click', () => { void this.accountAction('login'); });
    this.node('profile-signup').addEventListener('click', () => { void this.accountAction('signup'); });
    this.node('profile-password-action').addEventListener('click', () => { void this.memberAction('password'); });
    this.node('profile-signout').addEventListener('click', () => { void this.memberAction('signout'); });
    this.node('profile-export').addEventListener('click', () => { void this.exportData(); });
    this.node('profile-delete-open').addEventListener('click', () => { this.setDeleteOpen(true); });
    this.node('profile-delete-cancel').addEventListener('click', () => { this.setDeleteOpen(false, true); });
    this.node('profile-delete-form').addEventListener('submit', event => { event.preventDefault(); void this.deleteAccount(); });
    this.node('profile-delete-confirmation').addEventListener('input', () => {
      this.node('profile-delete-confirmation').removeAttribute('aria-invalid');
      this.node('profile-data-status').textContent = '';
      this.setDisabled(!this.canLeave);
    });
  }

  private node<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = this.surface.querySelector<T>(`#${id}`);
    if (!node) throw new Error(`Missing profile element ${id}`);
    return node;
  }
  private active(): boolean { return this.options.isActive?.() ?? !this.surface.hidden; }
  get canLeave(): boolean { return !this.writing && !this.actionPending; }

  async open(isCurrent = () => this.active()): Promise<void> {
    if (!this.canLeave) return;
    this.cancel(); this.profile = null; this.accountEnabled = false;
    this.resetDelete(); this.node('profile-data-status').textContent = '';
    this.node('profile-name-status').textContent = ''; this.name.removeAttribute('aria-invalid');
    await this.refresh(isCurrent);
  }

  cancel(): void {
    this.clearValidationNotice();
    this.generation++; this.readAbort?.abort(); this.readAbort = null;
    this.accountConfigurationDeferred = false;
    // A sent deletion is terminal even if a forced route cancellation follows.
    // Keep its response alive so successful deletion always clears the live client.
    if (this.dataAction !== 'delete') this.writeAbort?.abort();
    this.resetDelete();
    this.profileAccountKey = null;
    this.node('profile-content').hidden = true; this.node('profile-join').hidden = true;
    this.form.hidden = true;
    this.surface.setAttribute('aria-busy', 'false');
  }

  async refresh(isCurrent = () => this.active()): Promise<void> {
    if (!isCurrent() || !this.canLeave) return;
    this.resetDelete();
    this.node('profile-data-status').textContent = '';
    // Keep the identity that opened this page. Another tab's cookie change
    // must fail safely rather than select its new account for deletion/export.
    const accountKey = this.options.getAccountKey?.();
    this.profileAccountKey = accountKey && /^[a-f0-9]{64}$/.test(accountKey) ? accountKey : null;
    const generation = ++this.generation;
    this.readAbort?.abort(); const abort = new AbortController(); this.readAbort = abort;
    const current = () => generation === this.generation && isCurrent();
    this.surface.setAttribute('aria-busy', 'true');
    this.node('profile-content').hidden = true; this.node('profile-join').hidden = true;
    this.form.hidden = true;
    this.node('profile-retry').hidden = true;
    this.node('profile-status').textContent = 'Loading your profile…';
    try {
      await this.options.beforeLoad?.();
      if (!current()) return;
      const knownMember = this.options.isKnownMember?.() === true;
      const [profile, configuration] = await Promise.allSettled([
        this.client.getProfile(abort.signal),
        knownMember ? Promise.resolve(null) : this.client.getAccountConfiguration(abort.signal),
      ]);
      if (!current()) return;
      if (profile.status === 'rejected') throw profile.reason;
      let account = configuration;
      if (knownMember && profile.value.kind !== 'member') {
        [account] = await Promise.allSettled([this.client.getAccountConfiguration(abort.signal)]);
        if (!current()) return;
      }
      this.profile = profile.value;
      this.accountEnabled = account.status === 'fulfilled' && account.value?.enabled === true;
      this.accountConfigurationDeferred = account.status === 'fulfilled' && account.value === null;
      this.render(profile.value);
      this.options.onProfileChanged?.(profile.value);
      this.node('profile-status').textContent = account.status === 'rejected'
        ? 'Your profile is saved. Sign-in options could not be checked yet.' : '';
      this.node('profile-retry').hidden = account.status === 'fulfilled';
    } catch (error) {
      if (!current()) return;
      this.profile = null;
      this.node('profile-status').textContent = this.errorText(error);
      this.node('profile-retry').hidden = false;
      // An explicit profile/reconnect route may expose sign-in, but an expired
      // session must never be interpreted as a guest with zero statistics.
      if (needsAccountSignIn(error) && this.options.onAccountAction) {
        try {
          const configuration = await this.client.getAccountConfiguration(abort.signal);
          if (current() && configuration.enabled) {
            this.node('profile-join').hidden = false;
            this.node('profile-signup').hidden = true;
          }
        } catch { /* Retain the retry without guessing provider availability. */ }
      }
    } finally {
      if (current()) { this.surface.setAttribute('aria-busy', 'false'); this.readAbort = null; }
    }
  }

  private render(profile: StationProfile): void {
    const member = profile.kind === 'member';
    this.node('profile-content').hidden = !member;
    this.form.hidden = !member;
    this.node('profile-join').hidden = member || !this.accountEnabled || !this.options.onAccountAction;
    this.node('profile-signup').hidden = false;
    this.node('profile-password-action').hidden = !member || !this.options.onPasswordAction;
    this.node('profile-signout').hidden = !member || !this.options.onSignOutAction;
    this.node('profile-data-actions').hidden = !member;
    this.node('profile-delete-open').hidden = !member || !this.options.onAccountDeleted;
    if (member && !this.profileAccountKey) this.node('profile-data-status').textContent = 'Reopen your profile after signing in to manage your data.';
    if (!member) { this.name.value = ''; return; }
    this.name.value = profile.displayName ?? profile.suggestedDisplayName ?? '';
    this.previewAvatar();
    this.save.textContent = profile.displayName ? 'Save name' : 'Choose name';
    this.node('profile-name-note').textContent = !profile.displayName && profile.suggestedDisplayName
      ? 'Suggested from your sign-in. Edit or confirm the public name used with your completed puzzles.'
      : 'Your public name and completed puzzles, including guest history, appear on the leaderboards.';
    const stats = profile.stats;
    for (const [id, value] of [
      ['profile-current-streak', stats.currentStreak], ['profile-best-streak', stats.longestStreak],
      ['profile-clean-streak', stats.cleanStreak], ['profile-best-clean-streak', stats.longestCleanStreak],
      ['profile-played', stats.totalPlayed], ['profile-solved', stats.totalSolved], ['profile-failed', stats.totalFailed],
    ] as const) this.node(id).textContent = String(value);
    const rate = stats.totalSolved > 0 && stats.cleanSolves <= stats.totalSolved
      ? Math.floor(100 * stats.cleanSolves / stats.totalSolved) : null;
    this.node('profile-clean-rate').textContent = rate === null ? '—' : `${rate}%`;
    this.node('profile-clean-rate').setAttribute('aria-label', rate === null
      ? 'Clean solve rate unavailable before a solve' : `${rate}% of solved puzzles used no mistake or letter hint`);
    this.node('profile-week').replaceChildren(...weeklySignals(profile.serverDate, stats.weeklyActivity).map(day => {
      const item = document.createElement('li'); item.dataset.active = String(day.active); item.dataset.today = String(day.today);
      item.setAttribute('aria-label', day.description);
      const signal = document.createElement('span'); signal.className = 'activity-signal'; signal.setAttribute('aria-hidden', 'true');
      for (let index = 0; index < 5; index++) signal.appendChild(document.createElement('i'));
      const label = document.createElement('span'); label.className = 'activity-day'; label.textContent = day.label; label.setAttribute('aria-hidden', 'true');
      item.append(signal, label); return item;
    }));
    this.setDisabled(this.writing || this.actionPending);
  }

  private previewAvatar(): void {
    const container = this.surface.querySelector('#profile-avatar');
    if (container) renderPlayerAvatar(container, this.name.value, { size: 80 });
  }

  private setDisabled(disabled: boolean): void {
    this.name.disabled = disabled; this.save.disabled = disabled;
    for (const id of ['profile-password-action', 'profile-signout', 'profile-signin', 'profile-signup', 'profile-export', 'profile-delete-open', 'profile-delete-cancel', 'profile-delete-confirmation'])
      this.node<HTMLButtonElement>(id).disabled = disabled;
    for (const id of ['profile-export', 'profile-delete-open']) this.node<HTMLButtonElement>(id).disabled = disabled || !this.profileAccountKey;
    this.node<HTMLButtonElement>('profile-delete-submit').disabled = disabled
      || !this.profileAccountKey || this.node<HTMLInputElement>('profile-delete-confirmation').value !== 'DELETE';
    this.form.setAttribute('aria-busy', String(disabled));
    this.node('profile-data-actions').setAttribute('aria-busy', String(disabled));
  }

  private resetDelete(): void {
    this.node('profile-delete-panel').hidden = true;
    this.node('profile-delete-open').setAttribute('aria-expanded', 'false');
    this.node<HTMLInputElement>('profile-delete-confirmation').value = '';
    this.node('profile-delete-confirmation').removeAttribute('aria-invalid');
  }

  private setDeleteOpen(open: boolean, restoreFocus = false): void {
    if (!this.active() || !this.canLeave || this.profile?.kind !== 'member' || !this.options.onAccountDeleted || !this.profileAccountKey) return;
    this.resetDelete(); this.node('profile-data-status').textContent = '';
    this.node('profile-delete-panel').hidden = !open;
    this.node('profile-delete-open').setAttribute('aria-expanded', String(open));
    this.setDisabled(false);
    if (open) this.node('profile-delete-confirmation').focus({ preventScroll: true });
    else if (restoreFocus) this.node('profile-delete-open').focus({ preventScroll: true });
  }

  private dataNotice(text: string, kind: 'info' | 'success' | 'error'): void {
    const status = this.node('profile-data-status');
    status.textContent = text;
    if (this.options.notify) { status.classList.add('sr-only'); status.setAttribute('aria-live', 'off'); }
    else { status.classList.remove('sr-only'); status.setAttribute('aria-live', 'polite'); }
    this.options.notify?.(text, kind);
  }

  private async exportData(): Promise<void> {
    if (!this.active() || !this.canLeave || this.profile?.kind !== 'member' || !this.profileAccountKey) return;
    const expectedAccountKey = this.profileAccountKey;
    const generation = this.generation, abort = new AbortController(); this.writeAbort = abort;
    this.actionPending = true; this.dataAction = 'export'; this.setDisabled(true);
    this.node('profile-export').textContent = 'Preparing download…';
    this.node('profile-data-status').textContent = '';
    try {
      await this.options.beforeLoad?.();
      if (generation !== this.generation || !this.active()) return;
      const data = await this.accountClient.exportData(expectedAccountKey, abort.signal);
      if (generation !== this.generation || !this.active()) return;
      (this.options.downloadData ?? downloadAccountData)(data);
      this.dataNotice('Your data download is ready.', 'success');
    } catch (error) {
      if (generation === this.generation && this.active()) this.dataNotice(this.errorText(error), 'error');
    } finally {
      if (this.writeAbort === abort) { this.writeAbort = null; this.actionPending = false; this.dataAction = null; }
      if (generation === this.generation && this.active()) {
        this.node('profile-export').textContent = 'Download my data'; this.setDisabled(false);
      }
    }
  }

  private async deleteAccount(): Promise<void> {
    if (!this.active() || !this.canLeave || this.profile?.kind !== 'member' || !this.options.onAccountDeleted
      || !this.profileAccountKey || this.node('profile-delete-panel').hidden) return;
    const expectedAccountKey = this.profileAccountKey;
    const confirmation = this.node<HTMLInputElement>('profile-delete-confirmation');
    if (confirmation.value !== 'DELETE') {
      confirmation.setAttribute('aria-invalid', 'true'); confirmation.focus({ preventScroll: true });
      this.dataNotice('Type DELETE to confirm permanent account deletion.', 'error'); return;
    }
    const generation = this.generation, abort = new AbortController(); this.writeAbort = abort;
    this.actionPending = true; this.dataAction = 'delete'; this.setDisabled(true);
    this.node('profile-delete-submit').textContent = 'Deleting account…';
    this.node('profile-data-status').textContent = '';
    let deleted = false;
    try {
      await this.options.beforeLoad?.();
      if (generation !== this.generation || !this.active()) return;
      const outcome=await this.accountClient.deleteAccount(confirmation.value, expectedAccountKey, abort.signal);
      deleted = true; this.profile = null; this.resetDelete(); this.node('profile-content').hidden = true;
      // Always run the terminal cleanup, including after a forced cancellation.
      await this.options.onAccountDeleted(outcome);
    } catch (error) {
      if (deleted) this.dataNotice('Account deleted. Reload the page to continue.', 'info');
      else if (generation === this.generation && this.active()) this.dataNotice(this.errorText(error), 'error');
    } finally {
      if (this.writeAbort === abort) { this.writeAbort = null; this.actionPending = false; this.dataAction = null; }
      if (generation === this.generation && this.active()) {
        this.node('profile-delete-submit').textContent = 'Delete permanently'; this.setDisabled(deleted);
      }
    }
  }

  private async saveName(): Promise<void> {
    if (!this.active() || !this.canLeave || this.profile?.kind !== 'member') return;
    if (this.name.willValidate && !this.name.validity.valid) {
      this.nameError(this.name.validity.valueMissing ? 'Enter a display name.' : profileErrors.INVALID_STATION_NAME, true);
      this.name.focus(); return;
    }
    this.clearValidationNotice();
    const generation = this.generation, abort = new AbortController(); this.writeAbort = abort;
    const current = () => generation === this.generation && !abort.signal.aborted && this.active();
    this.writing = true; this.setDisabled(true);
    this.node('profile-name-status').textContent = 'Saving your display name…';
    this.node('profile-name-status').classList.remove('sr-only');
    this.node('profile-name-status').setAttribute('aria-live', 'polite');
    let invalid = false;
    try {
      const profile = await this.client.setName(this.name.value, abort.signal);
      if (!current()) return;
      this.profile = profile; this.render(profile);
      this.options.onProfileChanged?.(profile);
      if (!current()) return;
      this.node('profile-name-status').textContent = profile.kind === 'member'
        ? (this.options.notify ? '' : 'Display name saved.') : 'Sign in again before changing your display name.';
      if (profile.kind === 'member') this.options.notify?.('Display name saved.', 'success');
      if (profile.kind !== 'member') {
        this.node('profile-status').textContent = 'Sign in again before changing your display name.';
        // Another tab can sign out while the name request is in flight. A
        // member load skipped these options, so establish them before inviting
        // this now-confirmed guest to sign in; retry only the read on failure.
        if (this.accountConfigurationDeferred) {
          try {
            const configuration = await this.client.getAccountConfiguration(abort.signal);
            if (!current()) return;
            this.accountEnabled = configuration.enabled;
            this.accountConfigurationDeferred = false;
            this.render(profile);
            this.node('profile-retry').hidden = true;
          } catch {
            if (!current()) return;
            this.node('profile-status').textContent = 'Sign in again before changing your display name. Sign-in options could not be checked. Try loading again.';
            this.node('profile-retry').hidden = false;
          }
        }
      }
    } catch (error) {
      if (!current()) return;
      this.nameError(this.errorText(error), error instanceof CommunityClientError
        && ['INVALID_STATION_NAME', 'NAME_UNAVAILABLE'].includes(error.code)); invalid = true;
    } finally {
      if (this.writeAbort === abort) { this.writeAbort = null; this.writing = false; }
      if (current()) {
        this.setDisabled(false); if (invalid) this.name.focus({ preventScroll: true });
      }
    }
  }

  private nameError(text: string, validation = false): void {
    if (text !== this.validationNotice || !validation) this.clearValidationNotice();
    const status = this.node('profile-name-status'); status.textContent = text;
    status.classList.remove('sr-only'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    if (this.options.notify) {
      try {
        this.options.notify(text, 'error'); status.classList.add('sr-only');
        if (validation) this.validationNotice = text;
        status.removeAttribute('role'); status.setAttribute('aria-live', 'off');
      } catch { /* Native field guidance remains available if optional toasts fail. */ }
    }
    this.name.setAttribute('aria-invalid', 'true');
    const descriptions = new Set((this.nameDescription ?? '').split(/\s+/).filter(Boolean));
    descriptions.add('profile-name-status'); this.name.setAttribute('aria-describedby', [...descriptions].join(' '));
  }

  private clearValidationNotice(): void {
    const text = this.validationNotice; this.validationNotice = '';
    if (text) try { this.options.dismissNotice?.(text); }
    catch { /* Optional presentation must not interrupt profile/account controls. */ }
  }

  private async accountAction(mode: 'login' | 'signup'): Promise<void> {
    if (!this.active() || !this.canLeave || !this.options.onAccountAction) return;
    try { await this.options.onAccountAction(mode); }
    catch (error) { if (this.active()) this.node('profile-status').textContent = this.errorText(error); }
  }

  private async memberAction(action: 'password' | 'signout'): Promise<void> {
    if (!this.active() || !this.canLeave || this.profile?.kind !== 'member') return;
    const callback = action === 'password' ? this.options.onPasswordAction : this.options.onSignOutAction;
    if (!callback) return;
    this.actionPending = true; this.setDisabled(true);
    const generation = this.generation, actionToken = ++this.actionToken;
    let succeeded = false;
    this.node('profile-status').textContent = action === 'signout' ? 'Signing out…' : '';
    try {
      await this.options.beforeLoad?.();
      if (generation !== this.generation || !this.active()) return;
      // Navigation callbacks have their own mutation gate. Release this page
      // after its save so a canceled handoff can reopen Profile immediately.
      if (action === 'password' || (action === 'signout' && this.options.signOutNavigates)) {
        this.actionPending = false; this.setDisabled(false);
      }
      await callback(); succeeded = true;
    }
    catch (error) { if (generation === this.generation && this.active()) this.node('profile-status').textContent = this.errorText(error); }
    finally {
      if (actionToken === this.actionToken) this.actionPending = false;
      if (generation === this.generation && this.active()) this.setDisabled(false);
    }
    if (action === 'signout' && succeeded && generation === this.generation && this.active()) await this.refresh();
  }

  private errorText(error: unknown): string {
    if (error instanceof AccountClientError && error.code === 'SAME_ACCOUNT_REQUIRED')
      return 'Your account changed in another tab. Reload the page before managing your data.';
    if (error instanceof CommunityClientError) return profileErrors[error.code] ?? 'Your profile could not load this update. Please try again.';
    return error instanceof AccountClientError ? error.message : 'Your profile could not load this update. Please try again.';
  }
}

/** The file is created locally from the safe export; no additional request or storage. */
export function downloadAccountData(data: AccountDataExport): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url; link.download = `ghost-signal-data-${new Date(data.exportedAt).toISOString().slice(0, 10)}.json`; link.hidden = true;
  try { document.body.appendChild(link); link.click(); }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
