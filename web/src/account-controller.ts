import { AccountClient, AccountClientError, type AccountCallback, type AccountSession,
  type AccountProvider, type AccountProviders, type AccountProviderRedirect, type AccountPrivacyScope, type AccountDataExport, type AccountDeletionOutcome } from './account-client.js';
import type { ToastKind } from './toast-controller.js';
import { PageTransitionController } from './page-transition.js';
import { CommunityClient, CommunityClientError, type StationProfile } from './community-client.js';
import { renderPlayerAvatar } from './themed-player-avatar.js';
import { downloadAccountData } from './profile-controller.js';
import type { ProviderProofReconnect } from './account-provider-reconnect.js';

export type AccountView = 'loading' | 'login' | 'signup' | 'recovery' | 'verification-sent' | 'recovery-sent' | 'password' | 'connected' | 'unavailable' | 'name' | 'name-unavailable' | 'data';
export interface AccountOptions {
  client?: AccountClient;
  communityClient?: CommunityClient;
  onSessionChanged: (destination?: 'profile' | 'daily') => void;
  onReconnect: () => Promise<void>;
  isActive?: () => boolean;
  onClose?: () => void;
  onViewChange?: (view: AccountView, title: string) => void;
  onIdentity?: (session: AccountSession | null) => void;
  onProfileChanged?: (profile: StationProfile, accountKey: string) => void;
  onAvailability?: (enabled: boolean) => void;
  beforeProvider?: () => Promise<void>;
  providerProofReconnect?: ProviderProofReconnect;
  redirect?: (path: AccountProviderRedirect) => void;
  /** General outcomes and validation; security/recovery guidance stays visible. */
  notify?: (text: string, kind?: ToastKind) => void;
  /** Resolve only obsolete field guidance; identity/recovery notices remain. */
  dismissNotice?: (text: string) => void;
  reduceMotion?: () => boolean;
  onAccountDeleted?: (outcome:AccountDeletionOutcome) => void | Promise<void>;
  downloadData?: (data:AccountDataExport) => void;
  onContinueGuest?: () => void | Promise<void>;
}
const copies: Record<AccountView, { title: string; copy: string; submit: string }> = {
  loading: { title: 'Sign in', copy: 'Connecting to your profile…', submit: '' },
  login: { title: 'Welcome back', copy: 'Sync your history and streaks. Completed results appear under your public name; existing account attempts are kept.', submit: 'Sign in' },
  signup: { title: 'Keep your signal', copy: 'Sync your saved puzzles and streaks across devices. Your solved puzzles join the leaderboard under your chosen public name.', submit: 'Create account' },
  recovery: { title: 'Find your way back', copy: 'Enter your email address and we’ll send a link to reset your password.', submit: 'Send reset link' },
  'verification-sent': { title: 'Check your email', copy: 'If this address can be registered, a confirmation link is on its way. Open it in this browser, then choose your public name.', submit: '' },
  'recovery-sent': { title: 'Check your email', copy: 'If an account matches that address, a reset link is on its way. Open it in this browser to choose a new password.', submit: '' },
  password: { title: 'Choose a new password', copy: 'Use a new password to secure your profile. Then sign in again to reconnect it.', submit: 'Save password' },
  connected: { title: 'Your profile', copy: 'You’re signed in. Your saved attempts and streaks follow you when you sign in on another device.', submit: '' },
  unavailable: { title: 'Connection paused', copy: 'Account sign-in is temporarily unavailable. Your puzzle progress stays saved.', submit: '' },
  name: { title: 'Choose your name', copy: 'Your public name on the leaderboard.', submit: '' },
  'name-unavailable': { title: 'Choose your name', copy: 'Your profile could not be loaded. Try again to finish setting up your name.', submit: '' },
  data: {title:'Your data',copy:'Manage your account without publishing a name.',submit:''},
};
function providerProofRequired(error: unknown): boolean {
  return (error instanceof AccountClientError || error instanceof CommunityClientError) && error.code === 'AUTH_PROVIDER_PROOF_REQUIRED';
}
function sessionRepairRequired(error: unknown): boolean {
  return (error instanceof AccountClientError || error instanceof CommunityClientError)
    && ['AUTH_SESSION_INVALID', 'AUTH_SESSION_REQUIRED', 'AUTH_PROVIDER_PROOF_REQUIRED'].includes(error.code);
}

export class AccountController {
  private readonly client: AccountClient;
  private readonly community: CommunityClient;
  private readonly form: HTMLFormElement;
  private readonly email: HTMLInputElement;
  private readonly password: HTMLInputElement;
  private readonly confirmation: HTMLInputElement;
  private readonly submit: HTMLButtonElement;
  private readonly close: HTMLButtonElement;
  private readonly legacyBack: HTMLButtonElement | null;
  private readonly status: HTMLElement;
  private readonly statusClassName: string;
  private readonly inputDescriptions = new Map<HTMLInputElement, string | null>();
  private readonly nameForm: HTMLFormElement;
  private readonly displayName: HTMLInputElement;
  private readonly nameSubmit: HTMLButtonElement;
  private nameRequired = false;
  private nameSession: AccountSession | null = null;
  private nameDraftKey: string | null = null;
  private nameAbort: AbortController | null = null;
  private bootstrapName: { session: AccountSession; profile: StationProfile | null; error?: unknown } | null = null;
  private authMutationOwner: object | null = null;
  private authMutationPending: Promise<void> | null = null;
  private passwordOutcome = '';
  private view: AccountView = 'loading';
  private busy = false;
  private generation = 0;
  private readAbort: AbortController | null = null;
  private recoverySession = false;
  private identityMayHaveChanged = false;
  private resettingPassword = false;
  private identity: { key: string; email: string | null } | null = null;
  private reconnecting = false;
  private unconfirmedIdentity = false;
  private needsSessionRepair = false;
  private providerProofRepair = false;
  private readonly providerContainer: HTMLElement | null;
  private readonly legalNotice: HTMLElement | null;
  private readonly providerButtons: Record<AccountProvider, HTMLButtonElement | null>;
  private providers: AccountProviders = { google: false, apple: false };
  private providerReadAbort: AbortController | null = null;
  private providerStartAbort: AbortController | null = null;
  private providerStarting = false;
  private readonly viewTransition: PageTransitionController;
  private modeRequest = 0;
  private modeFormOwner: number | null = null;
  private modeFormWasInert = false;
  private validationNotice = '';
  private privacyReturn: {view:'name'|'name-unavailable'|'connected';status:string;kind:string}|null=null;
  private privacyContext: {accountKey:string;scope:AccountPrivacyScope}|null=null;
  private privacyRead: AbortController|null=null;
  private privacyWrite: AbortController|null=null;
  private privacyDeleting=false;
  private privacyCompleted=false;

  constructor(private readonly dialog: HTMLElement, private readonly options: AccountOptions) {
    this.client = options.client ?? new AccountClient();
    this.community = options.communityClient ?? new CommunityClient();
    this.form = this.node('account-form'); this.email = this.node('account-email');
    this.password = this.node('account-password'); this.confirmation = this.node('account-password-confirm');
    this.submit = this.node('account-submit'); this.close = this.node('account-close'); this.status = this.node('account-status');
    this.nameForm = this.node('account-name-form'); this.displayName = this.node('account-display-name'); this.nameSubmit = this.node('account-name-submit');
    // Native constraints remain the source of validity; enhancement owns their
    // presentation so an invalid submit does not open a browser tooltip.
    this.form.noValidate = true;
    this.nameForm.noValidate = true;
    this.viewTransition = new PageTransitionController({
      reduceMotion: () => this.options.reduceMotion?.()
        ?? this.dialog.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false,
      isHidden: () => this.dialog.ownerDocument?.hidden ?? false,
    });
    this.statusClassName = this.status.className ?? '';
    this.legacyBack = this.dialog.querySelector('#account-back');
    for (const input of [this.email, this.password, this.confirmation, this.displayName]) this.inputDescriptions.set(input, input.getAttribute('aria-describedby'));
    this.providerContainer = this.dialog.querySelector('#account-providers');
    this.legalNotice = this.dialog.querySelector('#account-legal');
    this.providerButtons = { google: this.dialog.querySelector('#account-google'), apple: this.dialog.querySelector('#account-apple') };
    for (const provider of ['google', 'apple'] as const) {
      this.providerButtons[provider]?.addEventListener('click', () => { void this.startProvider(provider); });
    }
    this.renderProviders();
    this.form.addEventListener('submit', event => { event.preventDefault(); void this.send(); });
    this.nameForm.addEventListener('submit', event => { event.preventDefault(); void this.sendName(); });
    this.close.addEventListener('click', () => { void this.requestClose(); });
    this.legacyBack?.addEventListener('click', () => { void this.requestClose(); });
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); void this.requestClose(); });
    this.dialog.addEventListener('close', () => this.cancel());
    for (const element of Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('[data-account-view]'))) {
      element.addEventListener('click', () => {
        if (this.busy) return;
        const view = element.dataset.accountView;
        if (view === 'login' || view === 'signup' || view === 'recovery') void this.changeView(view);
      });
    }
    this.node('account-logout').addEventListener('click', () => { void this.signOut(); });
    this.node('account-retry').addEventListener('click', () => { if (!this.busy) void this.open(this.reconnecting); });
    this.node('account-data-open').addEventListener('click',()=>{void this.openData();});
    this.node('account-data-retry').addEventListener('click',()=>{void this.openData();});
    this.node('account-data-back').addEventListener('click',()=>{this.backFromData();});
    this.node('account-data-export').addEventListener('click',()=>{void this.exportAccountData();});
    this.node('account-data-delete-open').addEventListener('click',()=>{if(!this.busy&&this.privacyContext)this.setPrivacyDelete(true);});
    this.node('account-data-delete-cancel').addEventListener('click',()=>{if(!this.busy)this.setPrivacyDelete(false);});
    this.node('account-data-delete-form').addEventListener('submit',event=>{event.preventDefault();void this.deleteAccountData();});
    this.node('account-data-confirmation').addEventListener('input',()=>{this.setBusy(this.busy);});
    for (const input of [this.email, this.password, this.confirmation, this.displayName]) input.addEventListener('input', () => {
      this.clearValidationNotice();
      this.clearInputError(input); this.status.textContent = ''; this.resetStatusPresentation();
      if (input === this.displayName) this.previewName();
    });
  }

  private node<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = this.dialog.querySelector<T>(`#${id}`);
    if (!element) throw new Error(`Missing account element ${id}`);
    return element;
  }

  get canReconnect(): boolean { return this.identity !== null; }
  get isBusy(): boolean { return this.busy; }
  get canLeave(): boolean {
    return !this.busy && !this.recoverySession && !this.resettingPassword && !this.needsSessionRepair
      && !this.unconfirmedIdentity && !this.identityMayHaveChanged && !this.nameRequired;
  }
  private isActive(): boolean {
    if (this.options.isActive) return this.options.isActive();
    return 'open' in this.dialog ? (this.dialog as HTMLDialogElement).open : !this.dialog.hidden;
  }
  private closeView(): void {
    if (this.options.onClose) { this.cancel(); this.options.onClose(); }
    else if ('close' in this.dialog && typeof this.dialog.close === 'function') this.dialog.close();
    else { this.cancel(); this.dialog.hidden = true; }
  }

  /** Capture the original private identity before its first puzzle is loaded. */
  async bootstrap(): Promise<'ready' | 'signin' | 'recovery' | 'password-signin' | 'name' | 'cancelled'> {
    const generation = this.generation, abort = new AbortController(); this.readAbort?.abort(); this.readAbort = abort;
    const current = () => generation === this.generation && !abort.signal.aborted;
    try {
      if (this.authMutationPending) { await this.authMutationPending; if (!current()) return 'cancelled'; }
      if (this.passwordOutcome) return 'password-signin';
      const enabled = await this.client.enabled(abort.signal); if (!current()) return 'cancelled'; this.options.onAvailability?.(enabled);
      if (!enabled) { this.notifyIdentity(null); return 'ready'; }
      const session = await this.client.session(abort.signal); if (!current()) return 'cancelled';
      if (session.recovery) { this.notifyIdentity(null); return 'recovery'; }
      this.remember(session);
      if (!session.signedIn) { this.nameRequired = false; this.nameSession = null; return 'ready'; }
      try {
        const profile = await this.memberProfile(session, abort.signal); if (!current()) return 'cancelled';
        this.profileChanged(profile, session.accountKey!); if (!current()) return 'cancelled';
        if (profile.displayName !== null) { this.nameRequired = false; this.nameSession = null; return 'ready'; }
        this.bootstrapName = { session, profile };
      } catch (error) {
        if (!current()) return 'cancelled';
        if (sessionRepairRequired(error)) throw error;
        this.bootstrapName = { session, profile: null, error };
      }
      this.nameSession = session; this.nameRequired = true; return 'name';
    } catch (error) {
      if (!current()) return 'cancelled';
      if (sessionRepairRequired(error)) {
        this.notifyIdentity(null); return 'signin';
      }
      return 'ready'; // The game retains its ordinary network retry behavior.
    } finally { if (this.readAbort === abort) this.readAbort = null; }
  }

  async open(reconnect = false, preferred: 'login' | 'signup' = 'login'): Promise<void> {
    if (reconnect && !this.identity) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', 'Reconnect your original profile before changing accounts. Your waiting guesses are still on this page.');
    const prepared = !reconnect ? this.bootstrapName : null;
    const retry = !reconnect && this.view === 'name-unavailable' ? this.nameSession : null;
    const pending = this.authMutationPending;
    this.cancel(); const generation = this.generation;
    // Cancellation cannot undo a sent authentication request or its cookies.
    // A revived page reconciles only after that owner has actually settled.
    if (pending) { await pending; if (generation !== this.generation || !this.isActive()) return; }
    this.email.value = ''; this.identityMayHaveChanged = false; this.recoverySession = false;
    this.reconnecting = reconnect; this.unconfirmedIdentity = false; this.needsSessionRepair = false; this.providerProofRepair = false;
    if (this.passwordOutcome) {
      this.nameRequired = false; this.nameSession = null; this.resettingPassword = false; this.identityMayHaveChanged = true;
      this.identity = null; this.notifyIdentity(null); this.show('login'); this.status.textContent = this.passwordOutcome;
      this.passwordOutcome = ''; return;
    }
    if (reconnect) {
      this.nameRequired = false; this.nameSession = null;
      this.show('login'); this.email.value = this.identity!.email ?? '';
      this.node('account-copy').textContent = 'Sign in again to save your waiting guesses. Use the same profile.';
      if (this.options.providerProofReconnect) {
        const abort = new AbortController(); this.readAbort = abort;
        try { await this.client.session(abort.signal); }
        catch (error) {
          if (generation !== this.generation || !this.isActive()) return;
          if (providerProofRequired(error)) {
            this.providerProofRepair = true; this.needsSessionRepair = true; this.notifyIdentity(null);
            this.error(error); void this.loadProviders(generation);
          }
        } finally { if (this.readAbort === abort) this.readAbort = null; }
      }
      return;
    }
    if (prepared) {
      this.remember(prepared.session); this.nameSession = prepared.session; this.nameRequired = true;
      if (prepared.profile) this.showName(prepared.session, prepared.profile);
      else this.nameUnavailable(prepared.error);
      return;
    }
    if (retry && this.identity?.key === retry.accountKey) {
      await this.loadMember(retry, true); return;
    }
    this.show('loading');
    const abort = new AbortController(); this.readAbort = abort;
    try {
      const session = await this.client.session(abort.signal);
      if (generation !== this.generation || !this.isActive()) return;
      this.recoverySession = session.recovery;
      if (!session.recovery) this.remember(session); else this.notifyIdentity(null);
      this.email.value = session.email ?? '';
      if (session.signedIn && !session.recovery) { await this.loadMember(session, false); return; }
      this.nameRequired = false; this.nameSession = null;
      this.show(session.recovery ? 'password' : preferred);
      if (!session.recovery && !session.signedIn) void this.loadProviders(generation);
      this.node('account-connected-email').textContent = session.signedIn ? session.email ?? '' : '';
    } catch (error) {
      if (generation !== this.generation || !this.isActive()) return;
      this.needsSessionRepair = sessionRepairRequired(error);
      this.providerProofRepair = providerProofRequired(error);
      if (this.nameRequired && this.nameSession && !this.needsSessionRepair) { this.nameUnavailable(error); return; }
      this.nameRequired = false; this.nameSession = null;
      if (this.needsSessionRepair) this.notifyIdentity(null);
      this.show(this.unavailable(error) ? 'unavailable' : 'login'); this.error(error);
      if (this.providerProofRepair && this.options.providerProofReconnect) void this.loadProviders(generation);
    } finally { if (generation === this.generation) this.readAbort = null; }
  }

  async callback(callback: Extract<AccountCallback, { present: true }>): Promise<void> {
    if (this.authMutationPending) { await this.authMutationPending; if (!this.isActive()) return; }
    this.cancel(); this.email.value = ''; this.identityMayHaveChanged = true; this.reconnecting = false;
    this.show('loading');
    this.node('account-copy').textContent = 'Completing sign-in…';
    const finishMutation = this.beginAuthMutation();
    const generation = this.generation;
    const focusOwner = this.dialog.ownerDocument.activeElement;
    try {
      if (!callback.code) throw new AccountClientError('AUTH_LINK_INVALID', 'Sign-in could not be completed. Try again in this browser.');
      const result = await this.client.verify(callback.code);
      if (generation !== this.generation || !this.isActive()) return;
      if (result === 'password_required') { this.recoverySession = true; this.notifyIdentity(null); this.show('password', true); }
      else {
        const session = await this.client.session();
        if (generation !== this.generation || !this.isActive()) return;
        if (!session.signedIn || session.recovery || !session.accountKey) throw new AccountClientError('AUTH_SESSION_INVALID', 'Sign in again to reconnect your profile.');
        await this.finishAuthentication(session, generation, focusOwner);
      }
    } catch (error) { if (generation === this.generation && this.isActive()) { this.show(this.unavailable(error) ? 'unavailable' : 'login'); this.error(error); } }
    finally { finishMutation(); }
  }

  /** Reads may be cancelled. An in-flight account mutation keeps its dialog open. */
  cancel(): void {
    this.cancelViewMotion();
    this.clearValidationNotice();
    this.generation++; this.readAbort?.abort(); this.readAbort = null;
    this.dialog.setAttribute('aria-busy', 'false');
    this.bootstrapName = null;
    if (this.nameAbort) { this.nameAbort.abort(); this.nameAbort = null; this.setBusy(false); }
    this.providerReadAbort?.abort(); this.providerReadAbort = null;
    this.providerStartAbort?.abort(); this.providerStartAbort = null;
    this.providers = { google: false, apple: false };
    if (this.providerStarting) { this.providerStarting = false; this.setBusy(false); }
    this.renderProviders();
    this.clearPasswords();
    const cancellingPrivacyRead=!!this.privacyRead||!!this.privacyWrite&&!this.privacyDeleting;
    this.privacyRead?.abort();this.privacyRead=null;
    if(!this.privacyDeleting){this.privacyWrite?.abort();this.privacyWrite=null;if(cancellingPrivacyRead)this.setBusy(false);}
    this.privacyContext=null;this.privacyReturn=null;this.setPrivacyDelete(false);
    this.privacyCompleted=false;
  }

  private providerView(): boolean {
    if (this.providerProofRepair && this.options.providerProofReconnect) return this.view === 'login' && !this.recoverySession
      && !this.resettingPassword && !this.unconfirmedIdentity && !this.identityMayHaveChanged && !this.nameRequired;
    return ['login', 'signup'].includes(this.view) && !this.reconnecting && !this.recoverySession
      && !this.needsSessionRepair && !this.unconfirmedIdentity && !this.identityMayHaveChanged;
  }
  private renderProviders(): void {
    if (this.legalNotice) this.legalNotice.hidden = !['login', 'signup'].includes(this.view);
    const visible = this.providerView();
    for (const provider of ['google', 'apple'] as const) {
      const button = this.providerButtons[provider];
      if (button) { button.hidden = !visible || !this.providers[provider] || this.providerProofRepair && provider !== 'google'; button.disabled = this.busy || !this.providers[provider]; }
    }
    if (this.providerContainer) {
      this.providerContainer.hidden = !visible || !(['google', 'apple'] as const).some(provider => !!this.providerButtons[provider] && this.providers[provider] && (!this.providerProofRepair || provider === 'google'));
      this.providerContainer.setAttribute('aria-busy', String(this.providerStarting));
    }
  }
  private async loadProviders(generation: number): Promise<void> {
    if (!this.providerContainer || !Object.values(this.providerButtons).some(Boolean)) return;
    const abort = new AbortController(); this.providerReadAbort?.abort(); this.providerReadAbort = abort;
    try {
      const providers = await this.client.providers(abort.signal);
      if (generation !== this.generation || !this.isActive()) return;
      this.providers = providers; this.renderProviders();
    } catch { /* Optional discovery never blocks or replaces email sign-in. */ }
    finally { if (this.providerReadAbort === abort) this.providerReadAbort = null; }
  }
  private async startProvider(provider: AccountProvider): Promise<void> {
    if (this.busy || !this.isActive() || !this.providerView() || !this.providers[provider]) return;
    const generation = this.generation, abort = new AbortController(); this.providerStartAbort = abort;
    let redirected = false;
    this.providerStarting = true; this.clearPasswords(); this.setBusy(true); this.status.textContent = 'Opening secure sign-in…';
    try {
      if (this.providerProofRepair && provider === 'google' && this.options.providerProofReconnect) {
        const expected = this.identity?.key ?? null;
        const session = await this.options.providerProofReconnect({ expectedAccountKey: expected }, abort.signal);
        if (generation !== this.generation || !this.isActive() || abort.signal.aborted) return;
        if (!session.signedIn || session.recovery || !session.accountKey || expected !== null && session.accountKey !== expected)
          throw new AccountClientError('SAME_ACCOUNT_REQUIRED', 'Use the same profile to save your waiting guesses. No guesses have been discarded.');
        if (this.reconnecting) {
          // Keep the captured DailyClient. The guarded same-account session,
          // rather than a popup message, permits its existing queue to retry.
          await this.options.onReconnect();
          if (generation !== this.generation || !this.isActive() || abort.signal.aborted) return;
          this.remember(session); this.providerProofRepair = false; this.needsSessionRepair = false;
          this.notification('You’re reconnected.', 'success'); this.closeView();
        } else {
          this.providerProofRepair = false; this.needsSessionRepair = false;
          await this.finishAuthentication(session, generation, this.dialog.ownerDocument.activeElement);
        }
        return;
      }
      await this.options.beforeProvider?.();
      if (generation !== this.generation || !this.isActive() || !this.providerView()) return;
      const path = await this.client.oauth(provider, abort.signal);
      if (generation !== this.generation || !this.isActive() || !this.providerView()) return;
      if (this.options.redirect) this.options.redirect(path); else location.assign(path);
      redirected = true;
    } catch (error) {
      if (generation !== this.generation || !this.isActive()) return;
      if (error instanceof AccountClientError && error.code === 'AUTH_PROVIDER_UNAVAILABLE') this.providers[provider] = false;
      this.error(error);
    } finally {
      if (this.providerStartAbort === abort) this.providerStartAbort = null;
      if (generation === this.generation && !redirected) { this.providerStarting = false; this.setBusy(false); }
    }
  }

  /** Profile password help opens a form; only its explicit submission sends mail. */
  showRecovery(): void {
    if (!this.isActive() || !this.canLeave || !this.identity || this.reconnecting || this.view !== 'connected') return;
    this.show('recovery', true); this.email.value = this.identity.email ?? '';
  }

  /** Profile actions use the same full-page identity/repair gates as sign-out. */
  signOutFromProfile(): Promise<void> { return this.signOut(); }

  /** The shared header owns the single visible Back control. */
  closeFromHeader(): Promise<void> { return this.requestClose(); }

  private cancelViewMotion(): void {
    this.modeRequest++; this.viewTransition.cancel(); this.releaseModeForm();
  }
  private releaseModeForm(owner = this.modeFormOwner): void {
    if (owner === null || owner !== this.modeFormOwner) return;
    this.form.inert = this.modeFormWasInert; this.modeFormOwner = null;
  }
  /** Explicit mode changes keep the same form and never copy credential values. */
  private async changeView(view: 'login' | 'signup' | 'recovery'): Promise<void> {
    if (this.busy || this.nameRequired || !this.isActive() || this.dialog.inert) return;
    const request = ++this.modeRequest;
    if (this.modeFormOwner === null) this.modeFormWasInert = this.form.inert;
    this.modeFormOwner = request; this.form.inert = true;
    const document = this.dialog.ownerDocument;
    const startingFocus = document?.activeElement;
    try {
      await this.viewTransition.transition({
        from: this.form, to: this.dialog,
        isCurrent: () => request === this.modeRequest && !this.busy && this.isActive() && !this.dialog.inert,
        commit: () => {
          const keepsFocus = document?.activeElement === startingFocus;
          this.show(view, false, true); this.releaseModeForm(request);
          // Correct the old page position before focusing, rather than leaving
          // the first field above a short screen or jumping after entry motion.
          document?.defaultView?.scrollTo({ top: 0, behavior: 'instant' });
          if (keepsFocus && !document?.hidden) this.email.focus();
        },
      });
    } finally { this.releaseModeForm(request); }
  }

  private show(view: AccountView, focus = false, modeCommit = false): void {
    if (!modeCommit) this.cancelViewMotion();
    this.clearValidationNotice();
    this.view = view;
    this.clearPasswords();
    this.status.textContent = ''; this.status.dataset.kind = 'info'; this.resetStatusPresentation();
    for (const input of [this.email, this.password, this.confirmation, this.displayName]) this.clearInputError(input);
    const copy = copies[view];
    this.node('account-title').textContent = copy.title; this.node('account-copy').textContent = copy.copy;
    this.options.onViewChange?.(view, copy.title);
    const email = view === 'login' || view === 'signup' || view === 'recovery';
    const password = view === 'login' || view === 'signup' || view === 'password';
    const confirm = view === 'signup' || view === 'password';
    this.node('account-email-field').hidden = !email; this.email.required = email; this.email.disabled = !email;
    this.node('account-password-field').hidden = !password; this.password.required = password; this.password.disabled = !password;
    this.node('account-confirm-field').hidden = !confirm; this.confirmation.required = confirm; this.confirmation.disabled = !confirm;
    this.password.autocomplete = view === 'login' ? 'current-password' : 'new-password';
    this.password.minLength = view === 'login' ? 1 : 12;
    this.node('account-password-note').hidden = !confirm;
    this.form.hidden = !email && !password;
    this.nameForm.hidden = view !== 'name'; this.displayName.disabled = view !== 'name'; this.displayName.required = view === 'name';
    this.submit.textContent = copy.submit;
    this.node('account-create-link').hidden = view !== 'login' || this.reconnecting;
    this.node('account-forgot-link').hidden = view !== 'login';
    this.node('account-login-link').hidden = !['signup', 'recovery', 'verification-sent', 'recovery-sent'].includes(view);
    this.node('account-logout').hidden = view !== 'connected' && !this.nameRequired;
    this.node('account-connected-email').hidden = view !== 'connected';
    this.node('account-reset-link').hidden = view !== 'connected';
    this.node('account-data-view').hidden=view!=='data';
    this.node('account-data-open').hidden=!['name','name-unavailable','connected'].includes(view)||this.recoverySession||this.needsSessionRepair||!this.identity;
    this.node('account-retry').hidden = view !== 'unavailable' && view !== 'name-unavailable';
    this.node('account-retry').textContent = view === 'name-unavailable' ? 'Try loading again' : 'Try connecting again ↶';
    if (this.legacyBack) this.legacyBack.textContent = this.recoverySession || this.needsSessionRepair ? 'Continue as guest' : 'Back to the signal';
    this.close.setAttribute('aria-label', this.recoverySession ? 'Cancel password reset and continue as guest' : this.needsSessionRepair ? 'Continue as guest' : 'Close account');
    this.setBusy(this.busy);
    if (focus && !this.busy) (email ? this.email : password ? this.password : this.close).focus({ preventScroll: true });
  }

  private setBusy(busy: boolean): void {
    this.busy = busy; this.form.setAttribute('aria-busy', String(busy));
    this.nameForm.setAttribute('aria-busy', String(busy)); this.nameSubmit.disabled = busy; this.displayName.readOnly = busy;
    this.node<HTMLButtonElement>('account-retry').disabled = busy;
    this.close.disabled = busy && !(this.providerStarting && this.providerProofRepair);
    if (this.legacyBack) this.legacyBack.disabled = this.close.disabled;
    this.submit.disabled = busy;
    for (const button of Array.from(this.dialog.querySelectorAll<HTMLButtonElement>('[data-account-view], #account-logout'))) button.disabled = busy;
    for (const input of [this.email, this.password, this.confirmation]) input.readOnly = busy;
    this.renderProviders();
    for(const id of ['account-data-open','account-data-export','account-data-delete-open','account-data-delete-cancel','account-data-confirmation','account-data-back','account-data-retry'])
      (this.node(id) as HTMLButtonElement|HTMLInputElement).disabled=busy;
    this.node<HTMLButtonElement>('account-data-delete-submit').disabled=busy||!this.privacyContext||this.node<HTMLInputElement>('account-data-confirmation').value!=='DELETE';
  }
  private clearPasswords(): void { this.password.value = ''; this.confirmation.value = ''; }
  private beginAuthMutation(): () => void {
    const owner = {}; let resolve!: () => void;
    this.authMutationOwner = owner; this.authMutationPending = new Promise<void>(done => { resolve = done; });
    this.setBusy(true);
    return () => {
      if (this.authMutationOwner === owner) { this.authMutationOwner = null; this.authMutationPending = null; this.setBusy(false); }
      resolve();
    };
  }

  /** The captured account key is checked before any guest history can be linked. */
  private async memberProfile(session: AccountSession, signal: AbortSignal): Promise<StationProfile> {
    const key = session.signedIn && !session.recovery ? session.accountKey : null;
    if (!key) throw new AccountClientError('AUTH_SESSION_INVALID', 'Sign in again to reconnect your profile.');
    let profile: StationProfile;
    try { profile = await this.community.getProfile(signal, key); }
    catch (error) {
      if (!(error instanceof CommunityClientError) || error.code !== 'SESSION_REQUIRED' || signal.aborted) throw error;
      await this.client.linkPlayer(signal, key);
      profile = await this.community.getProfile(signal, key);
    }
    if (profile.kind !== 'member') throw new CommunityClientError('ACCOUNT_SESSION_REQUIRED', 'Sign in again to reconnect your profile.');
    return profile;
  }
  private profileChanged(profile: StationProfile, key: string): void {
    if (this.identity?.key !== key) return;
    this.options.onProfileChanged?.({ ...profile, stats: { ...profile.stats, weeklyActivity: [...profile.stats.weeklyActivity] } }, key);
  }
  /** Privacy is independent of Profile/name setup. These reads never link,
   * allocate, import or ask the game client to flush its waiting letters. */
  private async openData():Promise<void>{
    if(this.busy||!this.isActive()||this.dialog.inert||this.recoverySession||this.needsSessionRepair||!this.identity
      ||!['name','name-unavailable','connected','data'].includes(this.view))return;
    const key=this.identity.key,generation=this.generation,request=++this.modeRequest;
    this.privacyCompleted=false;this.node('account-data-back').textContent='Back';this.node('account-data-retry').hidden=false;
    if(this.view!=='data')this.privacyReturn={view:this.view as 'name'|'name-unavailable'|'connected',status:this.status.textContent??'',kind:this.status.dataset.kind??'info'};
    const from=this.view==='name'?this.nameForm:this.view==='data'?this.node('account-data-view'):this.dialog;
    const current=()=>generation===this.generation&&request===this.modeRequest&&this.isActive()&&!this.dialog.inert&&this.identity?.key===key;
    this.privacyContext=null;this.setPrivacyDelete(false);
    await this.viewTransition.transition({from,to:this.node('account-data-view'),isCurrent:current,commit:()=>this.show('data',false,true)});
    if(!current())return;
    const abort=new AbortController();this.privacyRead?.abort();this.privacyRead=abort;this.setBusy(true);
    this.node('account-data-actions').hidden=true;this.node('account-data-fallback').hidden=true;this.node('account-data-scope').textContent='Checking your account…';
    try{
      const configuration=await this.client.configuration(abort.signal);if(!current())return;
      if(!configuration.enabled||!configuration.scopedPrivacy){this.node('account-data-scope').textContent='These account controls are not available here yet.';this.node('account-data-fallback').hidden=false;return;}
      const session=await this.client.session(abort.signal);if(!current())return;
      if(!session.signedIn||session.recovery||session.accountKey!==key||!session.privacyScope)throw new AccountClientError('SAME_ACCOUNT_REQUIRED','Reopen your account to manage its data.');
      this.privacyContext={accountKey:key,scope:session.privacyScope};this.node('account-data-actions').hidden=false;
      this.node('account-data-scope').textContent=session.privacyScope==='unclaimed-account'
        ? 'This sign-in account has not been linked to this device’s guest puzzles.' : 'Your account includes its saved puzzles, streaks and leaderboard results.';
    }catch(error){if(current()){this.node('account-data-scope').textContent='Your account scope could not be confirmed.';this.node('account-data-fallback').hidden=false;this.error(error);}}
    finally{if(this.privacyRead===abort){this.privacyRead=null;this.setBusy(false);}}
  }
  private backFromData():void{
    if(this.busy||this.view!=='data'||!this.isActive()||this.dialog.inert)return;
    if(this.privacyCompleted){this.privacyCompleted=false;void Promise.resolve(this.options.onContinueGuest?.()).catch(error=>{this.privacyCompleted=true;if(this.isActive())this.error(error);});return;}
    if(!this.privacyReturn)return;
    const saved=this.privacyReturn,generation=this.generation,request=++this.modeRequest,key=this.identity?.key;
    this.privacyRead?.abort();this.privacyRead=null;this.privacyContext=null;this.setPrivacyDelete(false);
    void this.viewTransition.transition({from:this.node('account-data-view'),to:saved.view==='name'?this.nameForm:this.dialog,
      isCurrent:()=>generation===this.generation&&request===this.modeRequest&&this.isActive()&&!this.dialog.inert&&this.identity?.key===key,
      commit:()=>{this.show(saved.view,false,true);this.status.textContent=saved.status;this.status.dataset.kind=saved.kind;this.resetStatusPresentation();},
      focus:()=>{if(!this.dialog.ownerDocument.hidden)this.node('account-data-open').focus({preventScroll:true});}});
  }
  private setPrivacyDelete(open:boolean):void{
    this.node('account-data-delete-panel').hidden=!open;this.node('account-data-delete-open').setAttribute('aria-expanded',String(open));
    this.node<HTMLInputElement>('account-data-confirmation').value='';
    this.node('account-data-delete-copy').textContent=this.privacyContext?.scope==='unclaimed-account'
      ? 'This permanently deletes your account and any puzzles, streaks and leaderboard results saved to it. This device’s guest puzzles and waiting letters stay here.'
      : 'This permanently deletes your account, saved puzzles, streaks and leaderboard results.';
    this.node<HTMLButtonElement>('account-data-delete-submit').disabled=true;
    if(open)this.node('account-data-confirmation').focus({preventScroll:true});
  }
  private async exportAccountData():Promise<void>{
    const context=this.privacyContext;if(!context||this.busy||this.view!=='data'||!this.isActive()||this.dialog.inert||this.identity?.key!==context.accountKey)return;
    const generation=this.generation,abort=new AbortController();this.privacyWrite=abort;this.setBusy(true);
    const current=()=>generation===this.generation&&this.isActive()&&!this.dialog.inert&&this.view==='data'&&this.identity?.key===context.accountKey&&!abort.signal.aborted;
    try{const data=await this.client.exportData(context.accountKey,abort.signal,context.scope);if(!current())return;
      (this.options.downloadData??downloadAccountData)(data);this.notification('Your data download is ready.','success');}
    catch(error){if(current())this.error(error);}
    finally{if(this.privacyWrite===abort){this.privacyWrite=null;this.setBusy(false);}}
  }
  private async deleteAccountData():Promise<void>{
    const context=this.privacyContext;
    if(!context||this.busy||this.view!=='data'||!this.isActive()||this.dialog.inert||this.identity?.key!==context.accountKey||this.node('account-data-delete-panel').hidden||!this.options.onAccountDeleted)return;
    const confirmation=this.node<HTMLInputElement>('account-data-confirmation');if(confirmation.value!=='DELETE'){this.notification('Type DELETE to confirm permanent account deletion.','error');return;}
    const generation=this.generation,abort=new AbortController();this.privacyWrite=abort;this.privacyDeleting=true;const finish=this.beginAuthMutation();
    try{
      const outcome=await this.client.deleteAccount('DELETE',context.accountKey,abort.signal,context.scope);
      // Confirmed sent deletion still settles after forced route cancellation;
      // another Auth mutation cannot overtake the existing owner barrier.
      this.nameRequired=false;this.nameSession=null;this.bootstrapName=null;this.nameDraftKey=null;this.displayName.value='';
      this.identity=null;this.notifyIdentity(null);this.identityMayHaveChanged=false;this.privacyContext=null;this.privacyReturn=null;
      if(outcome.preserveGuestInstallation&&generation===this.generation&&this.isActive()){
        this.privacyCompleted=true;this.setPrivacyDelete(false);this.node('account-data-actions').hidden=true;
        this.node('account-logout').hidden=true;
        this.node('account-data-retry').hidden=true;this.node('account-data-scope').textContent='Account deleted. This device’s guest puzzles have been kept.';
        this.node('account-data-back').textContent='Return to puzzle';
      }
      await this.options.onAccountDeleted(outcome);
    }catch(error){if(generation===this.generation&&this.isActive()){
      this.error(error instanceof AccountClientError&&['NETWORK_ERROR','INVALID_RESPONSE'].includes(error.code)
        ? new AccountClientError(error.code,'We couldn’t confirm deletion. Keep this page open and check your account before trying again.',error.status):error);
      confirmation.value='';}}
    finally{this.privacyDeleting=false;if(this.privacyWrite===abort)this.privacyWrite=null;finish();}
  }
  private async loadMember(session: AccountSession, complete: boolean, focusOwner = this.dialog.ownerDocument.activeElement): Promise<void> {
    const key = session.accountKey, generation = this.generation, abort = new AbortController();
    if (!key || this.identity?.key !== key || !this.isActive()) return;
    this.nameSession = session; this.nameRequired = true;
    this.readAbort?.abort(); this.readAbort = abort;
    const current = () => generation === this.generation && !abort.signal.aborted && this.isActive() && this.identity?.key === key;
    this.dialog.setAttribute('aria-busy', 'true');
    try {
      const profile = await this.memberProfile(session, abort.signal); if (!current()) return;
      this.profileChanged(profile, key); if (!current()) return;
      if (profile.displayName === null) this.showName(session, profile, complete && this.dialog.ownerDocument.activeElement === focusOwner);
      else {
        this.nameRequired = false; this.nameSession = null;
        if (complete) this.connected(); else this.show('connected');
        this.node('account-connected-email').textContent = session.email ?? '';
      }
    } catch (error) { if (current()) this.nameUnavailable(error, false, complete && this.dialog.ownerDocument.activeElement === focusOwner); }
    finally { if (this.readAbort === abort) { this.readAbort = null; this.dialog.setAttribute('aria-busy', 'false'); } }
  }
  private async finishAuthentication(session: AccountSession, generation: number, focusOwner = this.dialog.ownerDocument.activeElement): Promise<void> {
    if (generation !== this.generation || !this.isActive()) return;
    this.nameRequired = true; this.nameSession = session; this.remember(session);
    try { await this.client.linkPlayer(undefined, session.accountKey!); }
    catch (error) { if (generation === this.generation && this.isActive()) this.nameUnavailable(error, false, this.dialog.ownerDocument.activeElement === focusOwner); return; }
    if (generation === this.generation && this.isActive()) await this.loadMember(session, true, focusOwner);
  }
  private showName(session: AccountSession, profile: StationProfile, focusStage = false): void {
    const key = session.accountKey!;
    this.nameSession = session; this.nameRequired = true;
    if (this.nameDraftKey !== key) { this.displayName.value = profile.suggestedDisplayName ?? ''; this.nameDraftKey = key; }
    this.show('name'); this.previewName(); this.settleNameView(focusStage);
  }
  private previewName(): void { renderPlayerAvatar(this.node('account-name-avatar'), this.displayName.value, { size: 80 }); }
  private settleNameView(focusStage: boolean): void {
    const document = this.dialog.ownerDocument;
    document.defaultView?.scrollTo({ top: 0, behavior: 'instant' });
    if (focusStage && !document.hidden) this.dialog.focus({ preventScroll: true });
  }
  private nameUnavailable(error: unknown, uncertain = false, focusStage = false): void {
    if (sessionRepairRequired(error)) {
      this.needsSessionRepair = true; this.providerProofRepair = providerProofRequired(error); this.nameRequired = false; this.nameSession = null;
      this.notifyIdentity(null); this.show('login'); this.error(error);
      if (this.providerProofRepair && this.options.providerProofReconnect) void this.loadProviders(this.generation);
      return;
    }
    this.nameRequired = true; this.show('name-unavailable');
    this.status.textContent = uncertain ? 'We couldn’t confirm your name. Try loading your profile to check.'
      : error instanceof AccountClientError || error instanceof CommunityClientError ? error.message : 'Your profile could not be loaded. Please try again.';
    this.status.dataset.kind = 'error';
    this.settleNameView(focusStage);
  }
  private async sendName(): Promise<void> {
    const session = this.nameSession, key = session?.accountKey;
    if (this.busy || !this.isActive() || this.dialog.inert || this.nameForm.inert || this.view !== 'name'
      || !this.nameRequired || !key || this.identity?.key !== key) return;
    if ((this.displayName.willValidate && !this.displayName.validity.valid) || !this.displayName.value.trim()) {
      this.validation('Enter a display name.', [this.displayName]); this.displayName.focus(); return;
    }
    const generation = this.generation, abort = new AbortController(); this.nameAbort = abort;
    const focusOwner = this.dialog.ownerDocument.activeElement;
    const current = () => generation === this.generation && !abort.signal.aborted && this.isActive() && this.identity?.key === key;
    this.clearValidationNotice(); this.setBusy(true); this.resetStatusPresentation(); this.status.textContent = 'Confirming your name…';
    let invalid = false;
    try {
      const profile = await this.community.setName(this.displayName.value, abort.signal, key); if (!current()) return;
      if (profile.kind !== 'member' || !profile.displayName) throw new CommunityClientError('INVALID_RESPONSE', 'Your name could not be confirmed.');
      this.profileChanged(profile, key); if (!current()) return;
      this.nameRequired = false; this.nameSession = null; this.connected();
    } catch (error) {
      if (!current()) return;
      if (error instanceof CommunityClientError && ['INVALID_STATION_NAME', 'NAME_UNAVAILABLE'].includes(error.code)) {
        this.validation(error.message, [this.displayName]); invalid = true;
      } else if (error instanceof CommunityClientError && error.code === 'NAME_RATE_LIMIT') {
        this.status.textContent = error.message; this.status.dataset.kind = 'error'; this.notification(error.message, 'error');
      } else this.nameUnavailable(error, error instanceof CommunityClientError && ['NETWORK_ERROR', 'INVALID_RESPONSE'].includes(error.code), this.dialog.ownerDocument.activeElement === focusOwner);
    } finally { if (this.nameAbort === abort) { this.nameAbort = null; this.setBusy(false); if (invalid && current()) this.displayName.focus(); } }
  }

  private async send(): Promise<void> {
    if (this.busy || !this.isActive() || !['login', 'signup', 'recovery', 'password'].includes(this.view)) return;
    const invalid = [this.email, this.password, this.confirmation]
      .find(input => !input.disabled && input.willValidate && !input.validity.valid);
    if (invalid) {
      const label = invalid === this.email ? 'email address' : invalid === this.confirmation ? 'password confirmation' : 'password';
      const text = invalid.validity.valueMissing ? `Enter your ${label}.`
        : invalid === this.email ? 'Enter a valid email address.'
        : invalid.validity.tooShort ? `Use at least ${invalid.minLength} characters for your password.`
        : invalid.validity.tooLong ? `Use no more than ${invalid.maxLength} characters for your ${label}.`
        : `Check your ${label} and try again.`;
      this.validation(text, [invalid]); invalid.focus(); return;
    }
    const view = this.view, email = this.email.value.trim(), password = this.password.value;
    if ((view === 'signup' || view === 'password') && password !== this.confirmation.value) {
      this.validation('The two passwords do not match.', [this.confirmation]); this.confirmation.focus(); return;
    }
    this.clearValidationNotice();
    const generation = this.generation;
    const focusOwner = this.dialog.ownerDocument.activeElement;
    const finishMutation = this.beginAuthMutation();
    const current = () => generation === this.generation && this.isActive();
    this.resetStatusPresentation(); this.status.textContent = view === 'recovery' ? 'Sending your reset link…' : view === 'signup' ? 'Creating your account…' : view === 'password' ? 'Saving your password…' : 'Signing in…';
    try {
      if (view === 'signup') { await this.client.signup(email, password); if (current()) this.show('verification-sent'); }
      else if (view === 'recovery') { await this.client.recovery(email); if (current()) this.show('recovery-sent'); }
      else if (view === 'password') {
        this.identityMayHaveChanged = true; this.resettingPassword = true;
        await this.client.password(password);
        this.passwordOutcome = 'Password saved. Sign in with your new password.';
        if (!current()) return;
        this.passwordOutcome = ''; this.recoverySession = false; this.resettingPassword = false; this.notifyIdentity(null);
        this.show('login'); this.status.textContent = 'Password saved. Sign in with your new password.';
      } else {
        this.identityMayHaveChanged = true; this.unconfirmedIdentity = this.reconnecting;
        await this.client.login(email, password);
        if (generation !== this.generation || !this.isActive()) return;
        const session = await this.client.session();
        if (generation !== this.generation || !this.isActive()) return;
        if (session.recovery || !session.signedIn || (this.reconnecting && session.accountKey !== this.identity?.key)) {
          await this.client.clearAuthentication(); this.notifyIdentity(null); this.unconfirmedIdentity = false; this.identityMayHaveChanged = false;
          throw new AccountClientError('SAME_ACCOUNT_REQUIRED', 'Use the same profile to save your waiting guesses. No guesses have been discarded.');
        }
        this.unconfirmedIdentity = false;
        if (this.reconnecting) {
          await this.client.linkPlayer(undefined, session.accountKey!); this.remember(session);
          this.identityMayHaveChanged = false;
          await this.options.onReconnect(); this.notification('You’re reconnected.', 'success'); this.closeView();
        } else await this.finishAuthentication(session, generation, focusOwner);
      }
    } catch (error) {
      if (view === 'password' && error instanceof AccountClientError && error.code === 'AUTH_PASSWORD_UPDATED')
        this.passwordOutcome = 'Your password was changed. Sign in again. We couldn’t sign out your other devices yet.';
      if (!current()) return;
      if (this.reconnecting && this.unconfirmedIdentity && !providerProofRequired(error)) {
        try { await this.client.clearAuthentication(); this.notifyIdentity(null); this.unconfirmedIdentity = false; this.identityMayHaveChanged = false; }
        catch { /* Keep the dialog until a verified identity is established. */ }
      }
      if (view === 'password' && error instanceof AccountClientError && error.code === 'AUTH_PASSWORD_UPDATED') {
        this.passwordOutcome = '';
        this.recoverySession = false; this.resettingPassword = false; this.notifyIdentity(null); this.show('login');
        this.status.textContent = 'Your password was changed. Sign in again. We couldn’t sign out your other devices yet.';
        this.status.dataset.kind = 'error';
      } else {
        if (this.unavailable(error) && !this.reconnecting && view !== 'password') this.show('unavailable');
        this.error(error);
      }
    }
    finally { if (generation === this.generation) this.clearPasswords(); finishMutation(); }
  }

  private connected(): void {
    this.show('loading'); this.node('account-copy').textContent = 'Loading your profile…';
    this.notification('You’re signed in.', 'success');
    this.options.onSessionChanged('profile');
  }
  private async signOut(): Promise<void> {
    if (this.busy || !this.isActive()) return;
    this.readAbort?.abort(); this.readAbort = null; this.bootstrapName = null; this.dialog.setAttribute('aria-busy', 'false');
    const generation = this.generation, current = () => generation === this.generation && this.isActive();
    const finishMutation = this.beginAuthMutation();
    this.identityMayHaveChanged = true; this.notifyIdentity(null); this.status.textContent = 'Signing out…';
    try { await this.client.logout(); if (!current()) return; this.recoverySession = false; this.identity = null; this.nameRequired = false; this.nameSession = null; this.nameDraftKey = null; this.displayName.value = ''; this.notification('You’re signed out.', 'success'); this.options.onSessionChanged('daily'); }
    catch (error) { if (current()) this.error(error); }
    finally { finishMutation(); }
  }
  private async requestClose(): Promise<void> {
    if (this.providerStarting && this.providerProofRepair) { this.providerStartAbort?.abort(); return; }
    if (this.busy) return;
    if(this.view==='data'){this.backFromData();return;}
    if (this.nameRequired) { this.status.textContent = 'Confirm your public name or sign out to continue.'; this.resetStatusPresentation(); return; }
    if (this.reconnecting) {
      if (this.unconfirmedIdentity) { this.status.textContent = 'Reconnect your original account before returning to the puzzle. Your waiting guesses stay here.'; return; }
      if (this.providerProofRepair) { this.providerProofRepair = false; this.needsSessionRepair = false; }
      this.closeView(); return;
    }
    // Leaving an old-provider repair screen is navigation, not consent to
    // discard the retained Auth session or detach its saved installation.
    if (this.providerProofRepair && !this.recoverySession && !this.resettingPassword && !this.identityMayHaveChanged) {
      this.providerProofRepair = false; this.needsSessionRepair = false;
      this.closeView(); return;
    }
    if (this.recoverySession || this.resettingPassword || this.needsSessionRepair) { await this.signOut(); return; }
    if (this.identityMayHaveChanged) { this.options.onSessionChanged(); return; }
    this.closeView();
  }
  private remember(session: AccountSession): void {
    const identity = session.signedIn && !session.recovery && session.accountKey ? { key: session.accountKey, email: session.email } : null;
    if (this.identity?.key !== identity?.key) { this.nameDraftKey = null; this.displayName.value = ''; }
    this.identity = identity;
    this.notifyIdentity(this.identity ? session : null);
  }
  private notifyIdentity(session: AccountSession | null): void { this.options.onIdentity?.(session ? { ...session } : null); }
  private unavailable(error: unknown): boolean {
    return error instanceof AccountClientError && ['AUTH_UNAVAILABLE', 'ACCOUNT_UNAVAILABLE'].includes(error.code);
  }
  private error(error: unknown): void {
    const text = providerProofRequired(error)
      ? 'Sign in again to reconnect your profile. Your saved puzzles and waiting guesses stay here.'
      : error instanceof AccountClientError ? error.message : 'Your account could not connect. Please try again.';
    if (error instanceof AccountClientError && ['INVALID_AUTH_INPUT', 'AUTH_INVALID_CREDENTIALS'].includes(error.code)) {
      const fields = error.code === 'AUTH_INVALID_CREDENTIALS' ? [this.password]
        : [this.email, this.password, this.confirmation].filter(input => !input.disabled);
      this.validation(text, fields); return;
    }
    const inline = this.identityMayHaveChanged || this.recoverySession || this.reconnecting || this.needsSessionRepair || providerProofRequired(error)
      || (error instanceof AccountClientError && ['INVALID_AUTH_INPUT', 'AUTH_INVALID_CREDENTIALS', 'AUTH_EMAIL_UNVERIFIED',
        'AUTH_SESSION_REQUIRED', 'AUTH_SESSION_INVALID', 'AUTH_LINK_INVALID', 'AUTH_FLOW_EXPIRED',
        'AUTH_RECOVERY_REQUIRED', 'SESSION_REQUIRED', 'SAME_ACCOUNT_REQUIRED', 'AUTH_PASSWORD_UPDATED'].includes(error.code));
    this.status.textContent = inline || !this.notification(text, 'error') ? text : '';
    this.status.dataset.kind = 'error';
    this.resetStatusPresentation();
  }
  private validation(text: string, inputs: HTMLInputElement[]): void {
    if (text !== this.validationNotice) this.clearValidationNotice();
    const toasted = this.notification(text, 'error');
    if (toasted) this.validationNotice = text;
    this.status.textContent = text; this.status.dataset.kind = 'error';
    this.resetStatusPresentation();
    if (toasted) {
      this.status.className = `${this.statusClassName} sr-only`.trim();
      this.status.removeAttribute('role'); this.status.removeAttribute('aria-live');
    }
    for (const input of inputs) {
      input.setAttribute('aria-invalid', 'true');
      const description = this.inputDescriptions.get(input);
      input.setAttribute('aria-describedby', [description, this.status.id || 'account-status'].filter(Boolean).join(' '));
    }
  }
  private clearInputError(input: HTMLInputElement): void {
    input.removeAttribute('aria-invalid');
    const description = this.inputDescriptions.get(input);
    if (description) input.setAttribute('aria-describedby', description); else input.removeAttribute('aria-describedby');
  }
  private clearValidationNotice(): void {
    const text = this.validationNotice; this.validationNotice = '';
    if (text) try { this.options.dismissNotice?.(text); }
    catch { /* Optional presentation must not interrupt form or identity state. */ }
  }
  private resetStatusPresentation(): void {
    this.status.className = this.statusClassName; this.status.setAttribute('role', 'status'); this.status.setAttribute('aria-live', 'polite');
  }
  private notification(text: string, kind: ToastKind): boolean {
    if (!this.options.notify) return false;
    try { this.options.notify(text, kind); return true; }
    catch { return false; } // Optional notification UI must never interrupt identity repair.
  }
}
