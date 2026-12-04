import { CommunityClient, CommunityClientError, type StationProfile, type StationResult } from './community-client.js';
import { AccountClientError } from './account-client.js';
import type { ThemeId } from './theme-preference.js';
import { renderFinishComparison } from './finish-comparison.js';
import { resultHeadline } from './result-presentation.js';
import { resultForSharing, makeResultImage, sendResultShare, downloadResultImage, transmissionLink, challengeMessage, type ShareCardData } from './share-result.js';

export interface ResultsContext { puzzleId: string; number: number }
export interface ResultsOptions {
  client?: CommunityClient;
  isActive?: () => boolean;
  /** Scheduling hint only; the fresh profile response remains authoritative. */
  isKnownMember?: () => boolean;
  getShareTheme?: () => ThemeId;
  beforeLoad?: () => Promise<void>;
  onAccountAction?: (mode: 'signup' | 'login') => Promise<void>;
  onBoardAction: () => void;
  notify?: (text: string, kind?: 'info' | 'success' | 'error') => void;
}

export class ResultsController {
  private readonly client: CommunityClient;
  private context: ResultsContext | null = null;
  private update: StationResult | null = null;
  private generation = 0;
  private abort: AbortController | null = null;
  private shareData: ShareCardData | null = null;
  private preparedShare: { key: string; theme?: ThemeId; blob: Blob | null; file: File | null; ready: Promise<void> } | null = null;
  private sharing = false;

  constructor(private readonly surface: HTMLElement, private readonly options: ResultsOptions) {
    this.client = options.client ?? new CommunityClient();
    this.node('results-retry').addEventListener('click', () => { void this.refresh(); });
    this.node('results-account-action').addEventListener('click', () => { void this.accountAction('signup'); });
    this.surface.querySelector<HTMLElement>('#results-login-action')?.addEventListener('click', () => { void this.accountAction('login'); });
    this.node('results-board-action').addEventListener('click', () => options.onBoardAction());
    this.surface.querySelector<HTMLElement>('#results-share')?.addEventListener('click', () => { void this.share(); });
    this.surface.querySelector<HTMLElement>('#results-share-download')?.addEventListener('click', () => { void this.downloadShare(); });
    this.surface.querySelector<HTMLElement>('#results-share-copy')?.addEventListener('click', () => { void this.copyChallenge(); });
  }

  private node<T extends HTMLElement = HTMLElement>(id: string): T {
    const element = this.surface.querySelector<T>(`#${id}`);
    if (!element) throw new Error(`Missing results element ${id}`);
    return element;
  }
  private active(): boolean { return this.options.isActive?.() ?? !this.surface.hidden; }

  async open(context: ResultsContext, isCurrent = () => this.active()): Promise<void> {
    this.cancel(); this.context = context; this.update = null;
    await this.refresh(isCurrent);
  }

  cancel(): void {
    this.generation++; this.abort?.abort(); this.abort = null;
    this.shareData = null; this.preparedShare = null; this.sharing = false;
    this.clearShareFallback();
    delete this.surface.dataset.solvedResult;
    this.node('results-comparison').replaceChildren();
    this.surface.querySelector('#results-review-message')?.setAttribute('aria-expanded', 'false');
    const invite = this.node<HTMLDetailsElement>('results-invite');
    invite.open = false;
    const button = this.surface.querySelector<HTMLButtonElement>('#results-share'); if (button) button.disabled = false;
  }

  async refresh(isCurrent = () => this.active()): Promise<void> {
    if (!this.context || !isCurrent()) return;
    const context = this.context, generation = ++this.generation;
    this.abort?.abort(); const abort = new AbortController(); this.abort = abort;
    const current = () => generation === this.generation && isCurrent();
    this.surface.setAttribute('aria-busy', 'true');
    this.node('results-status').textContent = 'Finding your place in the signal…';
    this.node('results-retry').hidden = true; this.node('results-content').hidden = true;
    try {
      await this.options.beforeLoad?.();
      if (!current()) return;
      const {result,player,account} = await this.client.getView(context.puzzleId, abort.signal, {
        purpose: 'results', knownMember: this.options.isKnownMember?.() === true,
      });
      if (!current()) return;
      if (result.status === 'rejected') throw result.reason;
      this.update = result.value;
      const profile = player.status === 'fulfilled' ? player.value : null;
      const accountEnabled = account.status === 'fulfilled' && account.value?.enabled === true;
      this.render(result.value, profile, accountEnabled);
      this.node('results-status').textContent = player.status === 'rejected'
        ? 'Your result is saved. Profile details could not be loaded yet.'
        : account.status === 'rejected' && profile?.kind !== 'member' ? 'Your result is saved. Sign in is temporarily unavailable.' : '';
      this.node('results-retry').hidden = player.status === 'fulfilled' && (profile?.kind === 'member' || account.status === 'fulfilled');
      this.node('results-content').hidden = false;
    } catch (error) {
      if (!current()) return;
      this.node('results-status').textContent = this.errorText(error);
      this.node('results-retry').hidden = false;
    } finally {
      if (current()) { this.surface.setAttribute('aria-busy', 'false'); this.abort = null; }
    }
  }

  private render(update: StationResult, profile: StationProfile | null, accountEnabled: boolean): void {
    const { result } = update;
    const solved = result.status === 'solved';
    if (solved) this.surface.dataset.solvedResult = 'true';
    else delete this.surface.dataset.solvedResult;
    const heading = this.node('results-heading');
    const summary = this.node('results-summary');
    const headline = solved ? null : resultHeadline(update);
    heading.textContent = headline?.title ?? 'Your result';
    heading.className = solved ? 'sr-only' : 'results-heading';
    summary.textContent = headline?.summary ?? '';
    summary.hidden = solved;
    renderFinishComparison(this.node('results-comparison'), { surface: 'results', result: update, displayName: profile?.displayName });
    const review = this.surface.querySelector<HTMLElement>('#results-review-message');
    if (review) review.hidden = !solved;
    const showInvitation = profile?.kind === 'guest' && result.status === 'solved' && accountEnabled && !!this.options.onAccountAction;
    this.node('results-invite').hidden = !showInvitation;
    const login = this.surface.querySelector<HTMLElement>('#results-login-action');
    if (login) login.hidden = !showInvitation;
    this.prepareShare(update);
  }

  refreshShareTheme(): void {
    if (this.shareData && this.update && this.active()) this.prepareShare(this.update);
  }

  private prepareShare(update: StationResult): void {
    const button = this.surface.querySelector<HTMLButtonElement>('#results-share');
    if (!button || !this.context) return;
    this.shareData = resultForSharing(this.context, update); button.hidden = this.shareData === null;
    if (!this.shareData) { this.clearShareFallback(); this.preparedShare = null; return; }
    const theme = this.options.getShareTheme?.();
    const key = JSON.stringify([this.shareData, theme]);
    if (this.preparedShare?.key === key) return;
    this.clearShareFallback();
    const data = this.shareData, prepared = { key, theme, blob: null as Blob | null, file: null as File | null, ready: Promise.resolve() };
    this.preparedShare = prepared;
    // Prepare once after the saved result arrives. Native share can then open
    // directly within the later tap's activation rather than waiting for Canvas.
    prepared.ready = makeResultImage(data, theme).then(blob => {
      if (this.preparedShare !== prepared) return;
      prepared.blob = blob; prepared.file = new File([blob], `ghost-signal-${data.puzzleId}.png`, { type: 'image/png' });
    }).catch(() => { /* Text/link sharing remains available without an image. */ });
    const link = this.surface.querySelector<HTMLAnchorElement>('#results-share-link');
    if (link) { link.href = transmissionLink(data.puzzleId, theme); link.hidden = true; }
  }
  private clearShareFallback(): void {
    const fallback = this.surface.querySelector<HTMLElement>('#results-share-fallback'); if (fallback) fallback.hidden = true;
    const manual = this.surface.querySelector<HTMLElement>('#results-share-manual'); if (manual) manual.hidden = true;
    const message = this.surface.querySelector<HTMLTextAreaElement>('#results-share-message'); if (message) message.value = '';
    const link = this.surface.querySelector<HTMLAnchorElement>('#results-share-link'); if (link) { link.hidden = true; link.href = '/'; }
  }
  private shareNotice(text: string, kind: 'info' | 'success' | 'error'): void {
    if (this.options.notify) this.options.notify(text, kind);
    else this.node('results-status').textContent = text;
  }
  private async share(): Promise<void> {
    if (!this.active() || !this.shareData || this.sharing) return;
    const generation = this.generation, data = this.shareData, prepared = this.preparedShare;
    const button = this.surface.querySelector<HTMLButtonElement>('#results-share');
    this.sharing = true; if (button) button.disabled = true;
    try {
      const outcome = await sendResultShare(data, prepared?.file ?? null, navigator, prepared?.theme);
      if (generation !== this.generation || !this.active() || prepared !== this.preparedShare) return;
      if (outcome === 'fallback') {
        const fallback = this.surface.querySelector<HTMLElement>('#results-share-fallback');
        if (fallback) fallback.hidden = false;
      } else if (outcome === 'shared') this.shareNotice('Challenge sent to your share app.', 'success');
    } catch { if (generation === this.generation && this.active()) this.shareNotice('Sharing is unavailable. Please try again.', 'error'); }
    finally {
      if (generation === this.generation) { this.sharing = false; if (button) button.disabled = false; }
    }
  }
  private async downloadShare(): Promise<void> {
    if (!this.active() || !this.shareData || !this.preparedShare || this.sharing) return;
    const generation = this.generation, data = this.shareData, prepared = this.preparedShare;
    this.sharing = true;
    try {
      await prepared.ready;
      if (generation !== this.generation || !this.active() || this.preparedShare !== prepared) return;
      if (!prepared.blob) { this.shareNotice('Image unavailable. You can still copy your challenge.', 'error'); return; }
      downloadResultImage(data, prepared.blob); this.shareNotice('Your challenge image is ready.', 'success');
    } catch {
      if (generation === this.generation && this.active()) this.shareNotice('Image unavailable. You can still copy your challenge.', 'error');
    } finally { if (generation === this.generation) this.sharing = false; }
  }
  private async copyChallenge(): Promise<void> {
    if (!this.active() || !this.shareData || this.sharing) return;
    const generation = this.generation, prepared = this.preparedShare;
    const invitation = challengeMessage(this.shareData, prepared?.theme);
    this.sharing = true;
    try {
      await navigator.clipboard.writeText(invitation);
      if (generation === this.generation && prepared === this.preparedShare && this.active()) this.shareNotice('Challenge copied.', 'success');
    } catch {
      if (generation !== this.generation || prepared !== this.preparedShare || !this.active()) return;
      const link = this.surface.querySelector<HTMLAnchorElement>('#results-share-link'); if (link) link.hidden = false;
      const manual = this.surface.querySelector<HTMLElement>('#results-share-manual');
      const message = this.surface.querySelector<HTMLTextAreaElement>('#results-share-message');
      if (manual && message) {
        message.value = invitation; manual.hidden = false;
        message.focus({ preventScroll: true }); message.select();
      }
      this.shareNotice('Copy the selected challenge and send it to a friend.', 'info');
    } finally { if (generation === this.generation) this.sharing = false; }
  }

  private async accountAction(mode: 'signup' | 'login'): Promise<void> {
    if (!this.options.onAccountAction || !this.active()) return;
    try { await this.options.onAccountAction(mode); }
    catch (error) { if (this.active()) this.node('results-status').textContent = this.errorText(error); }
  }
  private errorText(error: unknown): string {
    return error instanceof CommunityClientError || error instanceof AccountClientError
      ? error.message : 'Your result could not be loaded. Your finished attempt is still saved; please try again.';
  }
}
