// Daily frontend integration by Integration Assistant, using Kiro's client and shared codec.
import { CodecError } from '../../src/audio/error.js';
import { DailyClient, DailyClientError, type DailySnapshot, type Mapping, type PublicPuzzle } from './daily-client.js';
import { TransmissionController, TransmissionRecording, type TransmissionPhase } from './transmission.js';
import { ArrivalController } from './arrival.js';
import { pastGames, utcDateFromServer } from './past-games.js';
import { TutorialController } from './tutorial.js';
import { archivePath, archiveWaveform } from './archive-waveform.js';
import { WelcomeVisit, hasWelcomeCookie, welcomeCookie } from './welcome-visit.js';
import { MotionPreferenceController, isTouchHeightResize, shouldReduceMotion } from './motion-preference.js';
import { ResolutionController } from './resolution.js';
import { PuzzleInputController } from './puzzle-input.js';
import { formatElapsed, formatElapsedDuration, isAttemptFailed, letterFeedback, mistakeBudget } from './play-status.js';
import { ActivePlayClock, isActivePlay } from './active-play-clock.js';
import { CommunityController } from './community-controller.js';
import { AccountController } from './account-controller.js';
import { createProviderProofReconnect, hasRetainedAccountWork } from './account-provider-reconnect.js';
import { AccountClientError, needsAccountSignIn, readAccountCallback } from './account-client.js';
import { ResultsController } from './results-controller.js';
import { ResultHandoff, eligibleFreshResult } from './result-handoff.js';
import { ProfileController } from './profile-controller.js';
import { CustomSelect } from './custom-select.js';
import { SoundPreferenceController } from './sound-preference.js';
import { hintRetryDecision } from './hint-retry.js';
import { PageInteractionLock, PageTransitionController, StageHeightTransition } from './page-transition.js';
import { HintRevealController, type HintRevealToken } from './hint-reveal.js';
import { renderPlayerAvatar, refreshPlayerAvatarThemes } from './themed-player-avatar.js';
import { ToastController } from './toast-controller.js';
import { CommunityClient, type StationProfile } from './community-client.js';
import { startObservability } from './observability.js';
import { publicPageMetadata } from './public-page-metadata.js';
import { ThemePreferenceController, applyTheme, attachThemeLifecycle, challengeThemeFromUrl, challengeThemeQuery, puzzleIdFromUrl, THEME_LABELS, THEME_STORAGE_KEY, type ThemeChoice } from './theme-preference.js';
import { mountSeasonalSignals } from './seasonal-signal.js';
import { ArchiveProgressController, type ArchiveProgressState } from './archive-progress.js';
// Email links return to static HTML. Remove their one-use code before any API
// loading, navigation, or link-copying can retain it in the page URL.
const accountReturn = readAccountCallback(location.href);
function revealStation(): void {
    const root = document.documentElement;
    if (root.dataset.gameEnhanced === 'true') return;
    root.dataset.gameEnhanced = 'true';
    delete root.dataset.stationStartup;
    delete root.dataset.stationTuning;
}
if (accountReturn.present) history.replaceState(null, '', accountReturn.cleanUrl);
// A sign-in callback does not contribute a page view or performance event.
if (!accountReturn.present) startObservability();
function el<T extends HTMLElement = HTMLElement>(id: string): T {
    const node = document.getElementById(id);
    if (!node)
        throw new Error(`Missing element ${id}`);
    return node as T;
}
const main = el('game'), grid = el('puzzle-grid'), stage = el('receiver-stage');
const toasts = new ToastController(el('toast-region'));
const accountNotices = ['You’re signed in.', 'You’re signed out.', 'You’re reconnected.', 'Your account has been deleted.'];
try {
    const notice = sessionStorage.getItem('gs_account_notice'); sessionStorage.removeItem('gs_account_notice');
    if (notice && accountNotices.includes(notice)) toasts.show(notice, 'success');
} catch { /* Storage is optional; the destination still confirms the session. */ }
const wave = document.getElementById('signal-wave') as unknown as SVGSVGElement;
const trace = document.getElementById('signal-trace') as unknown as SVGPathElement;
const title = el('phase-title'), intro = el('intro'), status = el('status'), feedback = el('feedback');
const receiveButton = el<HTMLButtonElement>('receive-button'), replayButton = el<HTMLButtonElement>('replay-button');
const skipButton = el<HTMLButtonElement>('skip-button'), sound = el<HTMLInputElement>('sound');
const openingReplay = el<HTMLButtonElement>('opening-replay-button');
const arrival = new ArrivalController({ brand: document.querySelector<HTMLElement>('.wordmark')!, stage, caption: el('arrival-caption') },
    next => { document.body.dataset.arrival = next; revealStation(); refreshToolAvailability(); });
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const motionPreference = new MotionPreferenceController({ read: () => localStorage.getItem('gs_motion_preference'), write: value => localStorage.setItem('gs_motion_preference', value) });
const animationPreference = el<HTMLSelectElement>('animation-preference');
animationPreference.value = motionPreference.current;
const motionSelect = new CustomSelect(animationPreference, { label: 'Animations' });
const themeInput = el<HTMLSelectElement>('theme-preference');
let themeSelect: CustomSelect | null = null;
const themePreference = new ThemePreferenceController({
    puzzleId: puzzleIdFromLocation(),
    challengeTheme: challengeThemeFromUrl(new URL(location.href)),
    read: () => localStorage.getItem(THEME_STORAGE_KEY),
    write: value => localStorage.setItem(THEME_STORAGE_KEY, value),
    onChange: ({ choice, resolved }) => {
        applyTheme(document, choice, resolved);
        refreshPlayerAvatarThemes(document);
        refreshThemeControls(choice);
        results.refreshShareTheme();
    },
});
function refreshThemeControls(choice: ThemeChoice, syncChoice = true): void {
    const seasonalOption = themeInput.options[0];
    const automatic = themePreference.automatic;
    const label = automatic === themePreference.season ? `Follow the season · ${THEME_LABELS[automatic]}` : `Match this challenge · ${THEME_LABELS[automatic]}`;
    const labelChanged = seasonalOption.textContent !== label, choiceChanged = syncChoice && themeInput.value !== choice;
    if (labelChanged) seasonalOption.textContent = label;
    if (choiceChanged) themeInput.value = choice;
    if (labelChanged || choiceChanged) themeSelect?.refresh();
}
applyTheme(document, themePreference.current, themePreference.resolved);
refreshThemeControls(themePreference.current);
themeSelect = new CustomSelect(themeInput, { label: 'Theme' });
// A manual choice need not change at midnight, but the unselected automatic
// option must still show the current season when its menu next opens.
for (const event of ['pointerdown', 'keydown', 'focusin']) themeInput.parentElement?.addEventListener(event, () => {
    if (!themeSelect?.isOpen) refreshThemeControls(themePreference.current, false);
}, { capture: true });
let themeStorage: Storage | null = null;
try { themeStorage = localStorage; } catch { /* Theme remains usable without storage. */ }
attachThemeLifecycle(themePreference, { document, window, storageArea: themeStorage });
themeInput.addEventListener('change', () => themePreference.set(themeInput.value as ThemeChoice));
// Theme effects decorate retained DOM only; they never own guesses or timing.
mountSeasonalSignals(document);
const seasonalHouse = el<HTMLButtonElement>('seasonal-house');
seasonalHouse.addEventListener('click', () => {
    seasonalHouse.setAttribute('aria-pressed', String(seasonalHouse.getAttribute('aria-pressed') !== 'true'));
});
const pauseSeasonalScene = () => { document.body.dataset.seasonalPaused = String(document.hidden); };
pauseSeasonalScene();
document.addEventListener('visibilitychange', pauseSeasonalScene);
const soundPreference = new SoundPreferenceController({ read: () => localStorage.getItem('gs_sound_preference'), write: value => localStorage.setItem('gs_sound_preference', value) });
document.body.dataset.motion = shouldReduceMotion(motionPreference.current, reducedMotion.matches) ? 'reduced' : 'full';
const hintButton = el<HTMLButtonElement>('hint-button');
const saveStatus = el('save-status'), instruction = el('instruction'), clue = el('clue');
const retryButton = el<HTMLButtonElement>('retry-button'), restoreDraft = el<HTMLButtonElement>('restore-draft');
const welcomeDialog = el<HTMLDialogElement>('welcome-dialog');
const hintsDialog = el('hints-dialog');
const settingsDialog = el('settings-dialog'), leaderboardDialog = el('leaderboard-dialog');
const accountDialog = el('account-dialog');
const hintsButton = el<HTMLButtonElement>('hints-button'), settingsButton = el<HTMLButtonElement>('settings-button');
const stationTools = el('station-tools'), clueToggle = el<HTMLButtonElement>('clue-toggle');
let signedIn = false, accountsAvailable = false;
let signedInAccountKey: string | null = null;
let completingAccountProfile = false;
let resumePuzzleAfterSignIn = false;
const account = new AccountController(accountDialog, {
    dismissNotice: text => toasts.dismiss(text),
    notify: (text, kind) => {
        if (kind === 'success' && accountNotices.includes(text)) {
            try { sessionStorage.setItem('gs_account_notice', text); } catch { /* Optional notice only. */ }
        }
        toasts.show(text, kind);
    },
    isActive: () => activeView === 'account',
    reduceMotion: motionIsReduced,
    onClose: () => { resumePuzzleAfterSignIn = false; if (!pageStarted) startPage(); else void returnFromPage(); },
    onSessionChanged: destination => {
        if (destination) history.replaceState(null, '', viewUrl(destination === 'profile' && resumePuzzleAfterSignIn ? 'daily' : destination, currentRouteId));
        location.reload();
    },
    onIdentity: session => {
        const member = !!session?.signedIn && !session.recovery;
        const nextKey = member ? session?.accountKey ?? null : null;
        if (nextKey !== signedInAccountKey || member !== signedIn) archiveProgress.cancel(true);
        signedInAccountKey = nextKey;
        setSignedIn(member);
        if (activeView === 'past-games' && !document.hidden) void archiveProgress.load();
    },
    onProfileChanged: (profile, accountKey) => {
        if (signedIn && accountKey === signedInAccountKey) updatePlayerIdentity(profile);
    },
    onAvailability: enabled => { accountsAvailable = enabled; setSignedIn(signedIn); },
    onViewChange: view => {
        if (view === 'name' || view === 'name-unavailable') completingAccountProfile = true;
        else if (view !== 'loading' && view !== 'data') completingAccountProfile = false;
        if (activeView !== 'account') return;
        if (completingAccountProfile && location.hash !== '#account')
            history.replaceState(null, '', viewUrl('account', currentRouteId));
        refreshToolAvailability(); renderPastGames();
        const label = view === 'data' ? 'Your data' : completingAccountProfile ? 'Choose name' : view === 'signup' || view === 'verification-sent' ? 'Sign up' : view === 'recovery' || view === 'recovery-sent' || view === 'password' ? 'Reset password' : view === 'connected' ? 'Profile' : 'Sign in';
        el('guide-nav-title').textContent = label; document.title = `${label} — Ghost Signal`;
    },
    onReconnect: async () => {
        try { await client?.flush(); }
        catch (error) { if (error instanceof DailyClientError && error.code === 'REVISION_CONFLICT') report(error); else throw error; }
    },
    beforeProvider: async () => { await client?.flush(); },
    providerProofReconnect: createProviderProofReconnect(),
    onAccountDeleted: outcome => finishAccountDeletion(outcome),
    onContinueGuest: async()=>{pageStarted=true;await navigate(currentRouteId);},
});
const community = new CommunityController(leaderboardDialog, {
    isActive: () => activeView === 'leaderboard',
    beforeLoad: async () => {
        await client?.flush();
        const progress = client?.snapshot().progress;
        return { completed: progress?.status === 'solved', failed: isAttemptFailed(progress ?? null),
            rankingEligible: progress?.competition?.eligible === true && progress?.timing?.eligible === true };
    },
    onProfileChanged: updatePlayerIdentity,
    accountsAvailable: () => accountsAvailable,
    onAccountAction: mode => openAccount(mode),
    onProfileAction: async () => { await showSection('profile', true, currentRouteId); },
});
const results = new ResultsController(el('results-view'), {
    getShareTheme: () => themePreference.resolved,
    notify: (text, kind) => { toasts.show(text, kind); },
    isActive: () => activeView === 'daily' && !el('results-view').hidden,
    isKnownMember: () => signedIn,
    beforeLoad: async () => { await client?.flush(); },
    onAccountAction: mode => openAccount(mode),
    onBoardAction: () => { void showSection('leaderboard', true, currentRouteId); },
});
let profileNotice = '';
const playerProfile = new ProfileController(el('profile-view'), {
    dismissNotice: text => toasts.dismiss(text),
    notify: (text, kind) => {
        if (profileNotice && text !== profileNotice) toasts.dismiss(profileNotice);
        profileNotice = text; toasts.show(text, kind);
    },
    isActive: () => activeView === 'profile',
    isKnownMember: () => signedIn,
    getAccountKey: () => signedInAccountKey,
    signOutNavigates: true,
    beforeLoad: async () => { await client?.flush(); },
    onAccountAction: mode => openAccount(mode),
    onProfileChanged: updatePlayerIdentity,
    onPasswordAction: async () => { const outcome = await showSection('account', true, currentRouteId); if (outcome === 'accepted') account.showRecovery(); },
    onSignOutAction: async () => { const outcome = await showSection('account', true, currentRouteId); if (outcome === 'accepted') await account.signOutFromProfile(); },
    onAccountDeleted: outcome => finishAccountDeletion(outcome),
});
async function finishAccountDeletion(outcome:import('./account-client.js').AccountDeletionOutcome):Promise<void>{
    signedInAccountKey = null; completingAccountProfile = false;
    pageTransition.cancel(); hintReveal.cancel(); archiveProgress.cancel(true); playerProfile.cancel(); results.cancel(); setSignedIn(false);
    if(outcome.preserveGuestInstallation){
        // The server confirmed Auth-only erasure. Preserve the exact current
        // guest client/binding/queued operations and route; no flush or reload.
        toasts.show('Account deleted. Your guest puzzles are still here.','success');
        // Keep the confirmation surface. Only an explicit return/navigation
        // may load a puzzle when no installation/client is currently open.
        return;
    }
    ++epoch; clockSuspended = true; playClock.pause(); client?.dispose(); client = null;
    try { sessionStorage.setItem('gs_account_notice', 'Your account has been deleted.'); } catch { /* Optional success notice only. */ }
    history.replaceState(null, '', viewUrl('daily', undefined)); location.reload();
}
const hintReveal = new HintRevealController({ reduceMotion: motionIsReduced, isHidden: () => document.hidden });
let pendingHint: { kind: 'clue' | 'letter'; token: HintRevealToken } | null = null;
const pastList = el('past-games-list'), pastStatus = el('past-games-status');
const pastRetry = el<HTMLButtonElement>('past-games-retry');
const pastProgressStatus = el('past-games-progress-status');
const pastProgressRetry = el<HTMLButtonElement>('past-games-progress-retry');
let client: DailyClient | null = null, motion: TransmissionController | null = null, puzzle: PublicPuzzle | null = null;
let recording: TransmissionRecording | null = null, ciphertext = '', epoch = 0, received = false, busy = false, loading = false, restoring = false;
const playClock = new ActivePlayClock();
let clockSuspended = true, activityLeaseBlocked = false, nextReset = Infinity;
let selected = '', undoStack: Mapping[] = [], inputs: HTMLInputElement[] = [], targets: HTMLElement[] = [];
let inputCanEdit = false;
let conflictRevision: number | null = null;
let replayingOpening = false, navigatingToReplay = false, focusAfterReceive = false;
let retryAction: () => Promise<void> = async () => { await loadPuzzle(); };
let hintRetry: 'clue' | 'hint' | null = null;
let currentRouteId = puzzleIdFromLocation(), serverTodayId: string | null = null;
function projectArchive(items: readonly PublicPuzzle[], today: string) {
    const entries = pastGames(items, today);
    return { items, today, entries, listKey: JSON.stringify(entries.map(item => [item.id, item.number])) };
}
let archiveItems: ReturnType<typeof projectArchive> | null = null, archiveRequest = 0, archiveAbort: AbortController | null = null;
let archiveOpening: Promise<void> | null = null;
const archiveLinks = new Map<string, HTMLAnchorElement>();
let selectedArchiveLink: HTMLAnchorElement | undefined;
let archiveWaveCache: Readonly<Record<string, number[]>> = {};
let archiveWaveRequest = 0, archiveWaveAbort: AbortController | null = null, archiveWaveObserver: IntersectionObserver | null = null;
let newSignalAvailable = false;
let routeRequest = 0;
let navigationSaveTimer: number | undefined;
let cancelPendingDestination: (() => void) | undefined;
type PageView = 'daily' | 'past-games' | 'how-to-play' | 'hints' | 'settings' | 'leaderboard' | 'account' | 'profile';
type SectionView = Exclude<PageView, 'daily'>;
let viewIntent: PageView | null = null, viewIntentId = 0;
const viewPanels: Record<PageView, string> = { daily: 'daily-view', 'past-games': 'past-games', 'how-to-play': 'how-to-play', hints: 'hints-dialog', settings: 'settings-dialog', leaderboard: 'leaderboard-dialog', account: 'account-dialog', profile: 'profile-view' };
let activeView: PageView = 'daily';
const archiveProgress = new ArchiveProgressController({
    getOwner: () => signedIn ? signedInAccountKey : 'guest',
    isActive: () => activeView === 'past-games' && !document.hidden,
    onChange: renderArchiveProgress,
});
const pageTransition = new PageTransitionController({ reduceMotion: motionIsReduced, isHidden: () => document.hidden });
const stageLayout = new StageHeightTransition(el('game-frame'), motionIsReduced);
let pageEntry: Promise<unknown> = Promise.resolve();
const pageInteraction = new PageInteractionLock();
let deferredReception = false;
let navigationKey = '', navigationAnimation: Animation | undefined;
let welcomeVisit: WelcomeVisit | null = null, welcomeSeenInMemory = false, firstSessionWasExisting: boolean | null = null;
let welcomeFrame: number | null = null, welcomePreviewAbort: AbortController | null = null;
let welcomeReturnFocus = false;
let resultPresentation: 'none' | 'animating' | 'complete' = 'none';
let resultGeneration = 0, resultKey = '', skipResultOnSettle = false, automaticReveal = false;
let freshResultKey = '';
let inlineResultKey = '', inlineGeneration = 0, inlineAnimations: Animation[] = [];
let comparisonTravel: Animation | null = null;
const resultHandoff = new ResultHandoff({ onReady: key => {
    if (key === resultKey && activeView === 'daily' && resultPresentation === 'complete' && !document.hidden
        && client?.snapshot().progress?.status === 'solved' && !client.snapshot().actionPending)
        revealInlineResults(true);
} });
const resolution = new ResolutionController({ stage, wave, trace, grid,
    glyphLayer: el('resolution-layer'), panel: el('solved-panel'), message: el('solved-message') });
const puzzleInput = new PuzzleInputController({
    root: grid,
    isAvailable: () => !pageInteraction.held && activeView === 'daily' && received && !busy && !loading && !document.hidden
        && !document.querySelector('dialog[open]') && inputCanEdit,
    getReducedMotion: motionIsReduced,
    onSelect: input => {
        suppressWelcome(); selected = input.dataset.cipher!;
        inputs.forEach(other => other.parentElement!.classList.toggle('selected', other.dataset.cipher === selected));
    },
    onEdit: (input, value) => edit(input, value),
    onInvalid: text => message(text, 'error'),
    onUndo: undo,
    onSubmit: () => { void client?.flush().catch(report); },
});
type HistoryMode = 'push' | 'replace' | 'none';
type LoadOutcome = 'accepted' | 'blocked' | 'stale';

function puzzleIdFromLocation(): string | undefined {
    return puzzleIdFromUrl(new URL(location.href));
}
function puzzleUrl(id?: string): string {
    return id ? '/transmission/' + encodeURIComponent(id) + challengeThemeQuery(id, themePreference.challengeThemeFor(id)) : '/';
}
function applyRouteTheme(routeId: string | undefined, loadedId = routeId): void {
    const challenge = routeId ? challengeThemeFromUrl(new URL(location.href)) : undefined;
    themePreference.setPuzzle(loadedId, challenge?.puzzleId === routeId ? challenge : undefined);
}
function dailyDocumentTitle(): string {
    return publicPageMetadata(puzzle, Boolean(currentRouteId && puzzle)).title;
}
/** Only a successfully loaded public route updates share/search metadata. */
function syncPublicPuzzleMetadata(): void {
    if (!puzzle || (currentRouteId && currentRouteId !== puzzle.id)) return;
    const challengeTheme = themePreference.challengeThemeFor(currentRouteId);
    const page = publicPageMetadata(puzzle, Boolean(currentRouteId), challengeTheme);
    const url = 'https://ghostsignal.builtby2.co.uk' + page.path;
    const imageAlt = currentRouteId ? `Ghost Signal. Transmission ${String(puzzle.number).padStart(3, '0')}, ${new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(puzzle.id + 'T00:00:00Z'))}.` : 'Ghost Signal. A daily cryptogram, carried by sound.';
    document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.setAttribute('href', url);
    for (const [selector, value] of [
        ['meta[name="description"]', page.description], ['meta[property="og:url"]', url + challengeThemeQuery(puzzle.id, challengeTheme)],
        ['meta[property="og:title"]', page.title], ['meta[name="twitter:title"]', page.title],
        ['meta[property="og:description"]', page.description], ['meta[name="twitter:description"]', page.description],
        ['meta[property="og:image"]', page.image], ['meta[name="twitter:image"]', page.image],
        ['meta[property="og:image:alt"]', imageAlt], ['meta[name="twitter:image:alt"]', imageAlt],
    ]) document.querySelector<HTMLMetaElement>(selector)?.setAttribute('content', value);
    const heading = document.getElementById('public-game-title'); if (heading) heading.textContent = page.heading;
    const copy = document.querySelector('#public-game-intro > p'); if (copy) copy.textContent = page.introCopy;
    const script = document.getElementById('site-structured-data');
    if (!script?.textContent) return;
    try {
        const data = JSON.parse(script.textContent) as { '@graph': Array<Record<string, unknown>> };
        const nodes = data['@graph'].filter(node => node['@type'] !== 'BreadcrumbList');
        const webPage = nodes.find(node => node['@type'] === 'WebPage');
        if (!webPage) return;
        Object.assign(webPage, { '@id': url + '#webpage', url, name: page.title, description: page.description });
        if (currentRouteId) {
            webPage.breadcrumb = { '@id': url + '#breadcrumb' };
            nodes.push({ '@type': 'BreadcrumbList', '@id': url + '#breadcrumb', itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Ghost Signal', item: 'https://ghostsignal.builtby2.co.uk/' },
                { '@type': 'ListItem', position: 2, name: 'Past puzzles', item: 'https://ghostsignal.builtby2.co.uk/archive' },
                { '@type': 'ListItem', position: 3, name: `Transmission ${String(puzzle.number).padStart(3, '0')}`, item: url },
            ] });
        } else delete webPage.breadcrumb;
        data['@graph'] = nodes;
        script.textContent = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
    } catch { /* A missing metadata block must never interrupt the game. */ }
}
function ordinaryClick(event: MouseEvent): boolean { return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey; }
function canRunDailyClock(): boolean {
    return !clockSuspended && !navigatingToReplay && !pageInteraction.held && isActivePlay({ daily: activeView === 'daily', ready: received && !busy && !loading,
        editable: !!client?.hasActiveAttempt && !client.actionPending && !activityLeaseBlocked,
        visible: !document.hidden, focused: document.hasFocus(), modalOpen: !!document.querySelector('dialog[open]') });
}
function motionIsReduced(): boolean { return shouldReduceMotion(motionPreference.current, reducedMotion.matches); }
function updateMotionPreference(): void {
    cancelHintAnimations();
    document.body.dataset.motion = motionIsReduced() ? 'reduced' : 'full';
    if (motionIsReduced()) { cancelInlineAnimations(); skipResultOnSettle = true; stageLayout.finish(); pageTransition.finish(); navigationAnimation?.cancel(); arrival.skip(); motion?.skip(); resolution.skip(); tutorial.skipAnimation(); }
}
function updateToolSelection(): void {
    for (const [button, view] of [[hintsButton, 'hints'], [settingsButton, 'settings'], [el('leaderboard-button'), 'leaderboard'], [el('profile-button'), 'profile']] as const) {
        const active = activeView === view;
        button.dataset.pending = String(viewIntent === view && !active);
        button.setAttribute('aria-pressed', String(active)); button.dataset.active = String(active);
    }
    for (const [id, view] of [['archive-button', 'past-games'], ['station-help-button', 'how-to-play']] as const) {
        const control = el(id);
        control.dataset.active = String(activeView === view);
        control.dataset.pending = String(viewIntent === view && activeView !== view);
    }
}
function setSignedIn(value: boolean): void {
    if (signedIn !== value) archiveProgress.cancel(true);
    signedIn = value; el('profile-button').hidden = !value;
    if (!value) { el('rail-player-avatar').replaceChildren(); el('rail-player-avatar').classList.add('station-icon', 'icon-profile'); }
    stationTools.dataset.profile = String(value); el('settings-auth').hidden = value || !accountsAvailable;
}
function updatePlayerIdentity(profile: StationProfile): void {
    setSignedIn(profile.kind === 'member');
    if (profile.kind !== 'member') return;
    const avatar = el('rail-player-avatar'); avatar.classList.remove('station-icon', 'icon-profile');
    renderPlayerAvatar(avatar, profile.displayName ?? 'Ghost Signal', { size: 32 });
}
function refreshToolAvailability(snapshot = client?.snapshot()): void {
    // Geometry is reserved throughout reception. Settings remains available for
    // opting into the remaining real PCM once the wordmark has docked.
    const ready = !loading && !!puzzle && !!recording && (received || busy) && document.body.dataset.arrival === 'ready';
    const railReady = !(activeView === 'account' && completingAccountProfile)
        && (activeView !== 'daily' || document.body.dataset.arrival === 'ready');
    stationTools.dataset.ready = String(railReady); stationTools.inert = !railReady; stationTools.setAttribute('aria-hidden', String(!railReady));
    hintsButton.hidden = false;
    el('leaderboard-button').hidden = false;
    settingsButton.hidden = false;
    const progress = snapshot?.progress;
    const hintsExhausted = progress?.clueRevealed === true && (!!progress.hintUsed || progress.status === 'solved' || isAttemptFailed(progress));
    hintsButton.dataset.exhausted = String(hintsExhausted);
    hintsButton.setAttribute('aria-label', hintsExhausted ? 'Hints used' : 'Hints');
    hintsButton.disabled = hintsExhausted || loading || busy || !!snapshot?.actionPending || (activeView === 'daily' && !ready);
    el<HTMLButtonElement>('leaderboard-button').disabled = loading || busy || (activeView === 'daily' && !ready);
    settingsButton.disabled = loading || !railReady;
    el<HTMLButtonElement>('profile-button').disabled = loading || (activeView === 'daily' && busy) || !railReady;
    const help = el('station-help-button'); help.inert = !railReady || (activeView === 'daily' && busy); help.setAttribute('aria-disabled', String(help.inert));
    if (activeView === 'how-to-play') help.setAttribute('aria-current', 'page'); else help.removeAttribute('aria-current');
    openingReplay.disabled = !received || busy || loading || !!snapshot?.actionPending;
    replayButton.disabled = !sound.checked || !received || busy || loading;
    sound.disabled = !recording || loading;
    el('hint-options').hidden = !puzzle;
    el('hints-unavailable').hidden = !!puzzle;
    updateToolSelection();
}
function updateClueDisclosure(snapshot = client?.snapshot()): void {
    const progress = snapshot?.progress;
    const shown = progress?.clueRevealed === true;
    const pair = progress?.hintUsed && puzzle ? Object.entries(progress.lockedMappings).find(([cipher]) => !Object.hasOwn(puzzle!.starters, cipher)) : undefined;
    const reserveClue = !shown && pendingHint?.kind === 'clue';
    const reserveLetter = !pair && pendingHint?.kind === 'letter';
    const letter = el('letter-hint');
    // Enter at the final geometry. The reserved space stays silent and invisible
    // until the player's own mutation confirms what may be disclosed.
    clue.toggleAttribute('data-hint-reserved', reserveClue);
    clue.inert = reserveClue;
    clue.hidden = !shown && !reserveClue;
    clueToggle.removeAttribute('aria-expanded');
    clueToggle.disabled = !puzzle || busy || !!snapshot?.actionPending || shown;
    el('clue-toggle-label').textContent = shown ? 'Clue revealed' : 'Reveal written clue';
    const mark = clueToggle.querySelector('[aria-hidden="true"]'); if (mark) mark.textContent = shown ? '✓' : '+';
    letter.toggleAttribute('data-hint-reserved', reserveLetter);
    letter.inert = reserveLetter;
    letter.hidden = !pair && !reserveLetter;
    const pairText = pair ? `${pair[0]} → ${pair[1]}` : '';
    if (el('letter-hint-pair').textContent !== pairText) el('letter-hint-pair').textContent = pairText;
    el('game-assistance').hidden = !received || (clue.hidden && letter.hidden);
    holdHintContent();
}
function cancelHintAnimations(): void {
    const reserved = pendingHint !== null;
    pendingHint = null; hintReveal.cancel();
    if (reserved) updateClueDisclosure();
}
function holdHintContent(): void {
    if (!pendingHint) return;
    const { kind, token } = pendingHint;
    hintReveal.hold(token, kind === 'clue' ? { clue } : {
        letter: el('letter-hint'), cells: inputs.filter(input => input.parentElement!.classList.contains('hinted')).map(input => input.parentElement!),
    });
}
async function animateHint(kind: 'clue' | 'letter', token: HintRevealToken): Promise<void> {
    if (pendingHint?.token !== token || activeView !== 'daily') return;
    holdHintContent();
    await pageEntry;
    if (pendingHint?.token !== token || activeView !== 'daily') return;
    await hintReveal.reveal(token);
    if (pendingHint?.token === token) pendingHint = null;
}
function closeToolDialogs(): void {
    cancelHintAnimations();
    updateToolSelection();
}
function openHints(): void {
    if (hintsButton.disabled || busy || loading) return;
    void toggleSection('hints');
}
function toggleSection(view: SectionView): Promise<LoadOutcome> {
    return (viewIntent ?? activeView) === view ? returnFromPage() : showSection(view, true, currentRouteId);
}
async function openAccount(preferred: 'login' | 'signup' = 'login'): Promise<void> {
    resumePuzzleAfterSignIn = activeView === 'daily' && document.body.dataset.dailyState === 'error' && !el('account-reconnect-button').hidden;
    let reconnect = false;
    const saved = client?.snapshot();
    try { if (hasRetainedAccountWork(saved)) await client?.flush(); }
    catch (error) {
        if (!needsAccountSignIn(error)) throw error;
        if (client?.snapshot().progress && !account.canReconnect) throw new AccountClientError('SAME_ACCOUNT_REQUIRED', 'Your sign-in changed while guesses were waiting. Keep this page open and reconnect your original account.');
        reconnect = account.canReconnect;
    }
    await showSection('account', true, currentRouteId, { reconnect, accountMode: preferred });
}
async function returnFromPage(): Promise<LoadOutcome> {
    if ((activeView === 'account' && !account.canLeave) || (activeView === 'profile' && !playerProfile.canLeave)) return 'blocked';
    return navigate(currentRouteId);
}
function readWelcomeMarker(): boolean {
    try { welcomeSeenInMemory ||= hasWelcomeCookie(document.cookie); } catch { /* Storage may be unavailable. */ }
    return welcomeSeenInMemory;
}
function writeWelcomeMarker(): void {
    if (welcomeSeenInMemory) return;
    welcomeSeenInMemory = true;
    document.cookie = welcomeCookie(location.protocol === 'https:');
}
function rememberWelcome(): void {
    welcomeVisit?.remember();
    try { writeWelcomeMarker(); } catch { /* Memory still suppresses repeats this visit. */ }
}
function suppressWelcome(): void {
    if (welcomeFrame !== null) cancelAnimationFrame(welcomeFrame);
    welcomeFrame = null;
    welcomeVisit?.suppress(); rememberWelcome();
    welcomeReturnFocus = false;
    if (welcomeDialog.open) welcomeDialog.close();
}
function captureSessionKind(current: DailyClient): void {
    const existing = current.getSessionWasExisting();
    if (firstSessionWasExisting === null && existing !== null) firstSessionWasExisting = existing;
}
async function loadWelcomePreview(): Promise<void> {
    welcomePreviewAbort?.abort();
    const abort = new AbortController(); welcomePreviewAbort = abort;
    const timer = setTimeout(() => abort.abort(), 12000);
    try {
        const response = await fetch('/audio/welcome.wav', { credentials: 'same-origin', mode: 'same-origin', signal: abort.signal });
        if (!response.ok) return;
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!welcomeDialog.open || abort.signal.aborted) return;
        el('welcome-preview-path').setAttribute('d', archiveWaveform(bytes).path);
    }
    catch { /* A neutral baseline keeps the invitation usable without audio. */ }
    finally { clearTimeout(timer); if (welcomePreviewAbort === abort) welcomePreviewAbort = null; }
}
function showWelcome(): void {
    if (activeView !== 'daily' || !received || busy || document.hidden || document.querySelector('dialog[open]')) return;
    stopClock(); motion?.setSoundEnabled(false);
    try {
        welcomeReturnFocus = true;
        welcomeDialog.showModal();
        void loadWelcomePreview();
    }
    catch { rememberWelcome(); resumeClock(); }
}
function offerWelcomeAfterOpening(): void {
    if (welcomeFrame !== null) cancelAnimationFrame(welcomeFrame);
    const turn = epoch, replay = replayingOpening;
    welcomeFrame = requestAnimationFrame(() => {
        welcomeFrame = null;
        if (turn !== epoch || activeView !== 'daily' || !received) return;
        if (welcomeVisit?.settled({ visible: !document.hidden, replay })) showWelcome();
    });
}
function clearNavigationWait(): void {
    window.clearTimeout(navigationSaveTimer);
    navigationSaveTimer = undefined;
    el('view-status').textContent = '';
}
function beginRoute(): number {
    cancelPendingDestination?.(); cancelPendingDestination = undefined;
    clearNavigationWait();
    pageInteraction.release();
    return ++routeRequest;
}
/** Keep the old panel on screen until the destination's own guarded read has finished. */
async function prepareDestination(request: number, label: string, cancel: () => void, load: (isCurrent: () => boolean) => Promise<void>): Promise<boolean> {
    cancelPendingDestination = cancel;
    const isCurrent = () => request === routeRequest && cancelPendingDestination === cancel;
    navigationSaveTimer = window.setTimeout(() => {
        if (isCurrent() && !document.hidden) el('view-status').textContent = label;
    }, 400);
    try {
        await load(isCurrent);
        return isCurrent();
    } finally {
        if (cancelPendingDestination === cancel) { cancelPendingDestination = undefined; clearNavigationWait(); }
    }
}
async function flushForRoute(current: DailyClient, request: number): Promise<void> {
    navigationSaveTimer = window.setTimeout(() => {
        if (request === routeRequest && !document.hidden) el('view-status').textContent = 'Saving your progress…';
    }, 400);
    try { await current.flush(); }
    finally { if (request === routeRequest) clearNavigationWait(); }
}
function viewFromLocation(): PageView { const view = location.hash.slice(1); return Object.hasOwn(viewPanels, view) ? view as PageView : 'daily'; }
function viewUrl(view: PageView, id: string | undefined): string { return puzzleUrl(id) + (view === 'daily' ? '' : '#' + view); }
function commitView(next: PageView, focus = true): void {
    const changed = next !== activeView;
    if (changed) { comparisonTravel?.cancel(); comparisonTravel = null; }
    if (changed && activeView === 'how-to-play') tutorial.cancel();
    if (changed) { resultHandoff.cancel(); freshResultKey = ''; }
    if (changed && activeView === 'leaderboard') community.cancel();
    if (changed && activeView === 'daily') {
        const surface = el('results-view');
        if (surface.dataset.solvedResult && !surface.hidden && !surface.dataset.pending)
            surface.style.setProperty('--last-result-height', surface.offsetHeight + 'px');
        results.cancel(); inlineGeneration++;
        // The controller is cancelled above, including its prepared challenge.
        // Hide the retained panel so returning reloads its confirmed result.
        el('results-view').hidden = true; delete el('results-view').dataset.pending;
        cancelInlineAnimations();
    }
    if (changed && activeView === 'account') account.cancel();
    if (changed && activeView === 'profile') playerProfile.cancel();
    if (changed && activeView === 'past-games') {
        archiveProgress.cancel();
        // A retained tile has already drawn its recording, even if the player
        // left during the first reveal. Returning must show it immediately.
        pastList.querySelectorAll('[data-wave-enter]').forEach(tile => tile.removeAttribute('data-wave-enter'));
    }
    if (changed) motion?.setSoundEnabled(false);
    motionSelect.close(); themeSelect?.close();
    activeView = next;
    refreshToolAvailability();
    document.body.dataset.pageView = next;
    for (const [view, id] of Object.entries(viewPanels)) {
        const panel = el(id); panel.hidden = view !== next; panel.inert = view !== next;
    }
    if (next === 'how-to-play') { rememberWelcome(); audioGestureTried = false; }
    if (next !== 'daily') {
        stopClock();
        document.body.dataset.arrival = 'ready';
        revealStation();
    }
    else resumeClock();
    const labels: Record<PageView, string> = { daily: 'Today', 'past-games': 'Archive', 'how-to-play': 'How to play', hints: 'Hints', settings: 'Settings', leaderboard: 'Leaderboard', account: 'Sign in', profile: 'Profile' };
    document.title = next === 'daily' ? dailyDocumentTitle() : `${labels[next]} — Ghost Signal`;
    if (next === 'daily') syncPublicPuzzleMetadata();
    const panel = el(viewPanels[next]);
    if (focus) { window.scrollTo({ top: 0, behavior: 'auto' }); panel.focus({ preventScroll: true }); }
    renderPastGames();
    if (changed && next === 'past-games') {
        if (!archiveItems && !archiveAbort && pastStatus.dataset.state !== 'error') void openArchiveIndex();
        void archiveProgress.load();
    }
    if (changed && next === 'how-to-play') void tutorial.start();
    if (changed && next === 'daily' && received && !deferredReception && client?.snapshot().progress?.revision === 0) {
        client.setMappings(client.snapshot().mappings, elapsed());
        void client.flush().catch(report);
    }
    if (changed && next === 'daily' && resultPresentation === 'complete' && el('results-view').hidden) revealInlineResults(false);
}
/** A shared chart should leave the old panel and arrive on the new one at the same position. */
function comparisonHandoff(next: PageView): { target: HTMLElement; bounds: DOMRect } | null {
    const returning = activeView === 'leaderboard' && next === 'daily';
    if ((!returning && !(activeView === 'daily' && next === 'leaderboard')) || motionIsReduced() || document.hidden) return null;
    const outgoing = el(returning ? 'community-comparison' : 'results-comparison');
    const incoming = el(returning ? 'results-comparison' : 'community-comparison');
    const source = outgoing.firstElementChild, target = incoming.firstElementChild;
    if (outgoing.hidden || incoming.hidden || !(source instanceof HTMLElement) || !(target instanceof HTMLElement) ||
        source.className !== target.className || source.textContent !== target.textContent) return null;
    const bounds = source.getBoundingClientRect();
    if (!bounds.width || !bounds.height || bounds.bottom <= 0 || bounds.top >= window.innerHeight) return null;
    return { target, bounds };
}
function moveComparison(handoff: ReturnType<typeof comparisonHandoff>, resize = true): void {
    if (!handoff || motionIsReduced() || document.hidden) return;
    const { target, bounds } = handoff;
    const end = target.getBoundingClientRect();
    if (!end.width || !end.height) return;
    const x = bounds.left - end.left, y = bounds.top - end.top;
    const sx = resize ? bounds.width / end.width : 1, sy = resize ? bounds.height / end.height : 1;
    if (Math.abs(x) + Math.abs(y) < 1 && Math.abs(sx - 1) + Math.abs(sy - 1) < .002) return;
    const movement = target.animate([
        { transformOrigin: 'top left', transform: `translate(${x}px, ${y}px) scale(${sx}, ${sy})` },
        { transformOrigin: 'top left', transform: 'none' },
    ], { duration: 220, easing: 'cubic-bezier(.22,.61,.36,1)' });
    comparisonTravel = movement;
    void movement.finished.catch(() => {}).then(() => { if (comparisonTravel === movement) comparisonTravel = null; });
}
/** Keep the score and the control that was just pressed together as a disclosure opens or closes. */
function changeStandingsDisclosure(target: HTMLElement, commit: () => void): void {
    const bounds = target.getBoundingClientRect(), previouslyScrolled = window.scrollY;
    comparisonTravel?.cancel(); comparisonTravel = null;
    stageLayout.change(commit);
    if (Math.abs(window.scrollY - previouslyScrolled) < 1) moveComparison({ target, bounds }, false);
}
/** Save guards remain with the routes; motion never owns puzzle or account state. */
async function transitionView(next: PageView, request: number, onCommit?: () => void): Promise<LoadOutcome> {
    if (request !== routeRequest) return 'stale';
    const from = el(viewPanels[activeView]), to = el(viewPanels[next]);
    const entry = pageTransition.transition({
        from, to, enterOnly: true, isCurrent: () => request === routeRequest,
        commit: () => {
            const sharedComparison = comparisonHandoff(next);
            stageLayout.change(() => {
                pageInteraction.release();
                commitView(next, false);
                onCommit?.();
                if (from !== to) window.scrollTo({ top: 0, behavior: 'auto' });
            });
            moveComparison(sharedComparison);
        },
        focus: from === to ? undefined : () => to.focus({ preventScroll: true }),
    });
    pageEntry = entry;
    const outcome = await entry;
    return outcome === 'completed' && request === routeRequest ? 'accepted' : 'stale';
}
async function showSection(id: SectionView, updateHistory: boolean, routeId: string | undefined,
    options: { reconnect?: boolean; accountMode?: 'login' | 'signup' } = {}): Promise<LoadOutcome> {
    if ((activeView === 'account' && !account.canLeave && id !== 'account') || (activeView === 'profile' && !playerProfile.canLeave)) {
        pageNotice(activeView === 'account' && completingAccountProfile
            ? 'Confirm your public name or sign out to continue.'
            : 'Please let your changes finish saving before leaving this page.'); return 'blocked';
    }
    const intent = ++viewIntentId; viewIntent = id; updateToolSelection();
    let request = beginRoute();
    const releaseOutgoing = pageInteraction.hold(el(viewPanels[activeView]));
    try {
    resultHandoff.cancel(); freshResultKey = '';
    suppressWelcome(); closeToolDialogs();
    skipResultOnSettle = true; settleResultBeforeLeaving();
    pageTransition.cancel();
    if (activeView === 'daily') {
        arrival.skip(); motion?.skip(); motion?.setSoundEnabled(false);
        stopClock();
        try { if (client?.snapshot().progress) await flushForRoute(client, request); }
        catch (error) {
            if (request !== routeRequest) return 'stale';
            if (!(id === 'account' && options.reconnect && needsAccountSignIn(error))) {
                report(error); pageNotice('Your changes could not be saved. Keep this page open and try again.');
                resumeClock(); return 'blocked';
            }
        }
    }
    if (request !== routeRequest) return 'stale';
    if (['hints', 'settings', 'leaderboard'].includes(id)
        && (!puzzle || routeId !== currentRouteId || (routeId !== undefined && puzzle.id !== routeId))) {
        const loadingPuzzle = loadPuzzle(routeId, 'none', id);
        const loadRequest = routeRequest;
        const outcome = await loadingPuzzle;
        if (loadRequest !== routeRequest) return 'stale';
        if (outcome !== 'accepted') return outcome;
        if (!puzzle) {
            history.replaceState(null, '', puzzleUrl(currentRouteId));
            commitView('daily');
            pageNotice(el('daily-view').dataset.sessionRepair === 'true' ? '' : 'The transmission could not be loaded. You can retry below.');
            return 'blocked';
        }
        request = loadRequest;
    }
    if (request !== routeRequest) return 'stale';
    if (id === 'past-games' && !archiveItems) {
        // The public index can finish in the background even if the player
        // changes their mind. Private progress is fetched only after entry.
        const ready = await prepareDestination(request, 'Opening the archive…', () => {}, openArchiveIndex);
        if (!ready || request !== routeRequest) return 'stale';
    }
    if (id === 'leaderboard' && puzzle) {
        const progress = client?.snapshot().progress;
        const context = { puzzleId: puzzle.id, number: puzzle.number, completed: progress?.status === 'solved',
            failed: isAttemptFailed(progress ?? null), rankingEligible: progress?.competition?.eligible === true && progress?.timing?.eligible === true };
        const ready = await prepareDestination(request, 'Opening the leaderboard…', () => community.cancel(), current => community.open(context, current));
        if (!ready || request !== routeRequest) return 'stale';
    }
    if (id === 'profile') {
        const ready = await prepareDestination(request, 'Opening your profile…', () => playerProfile.cancel(), current => playerProfile.open(current));
        if (!ready || request !== routeRequest) return 'stale';
    }
    let accountLoad: Promise<void> | null = null;
    const outcome = await transitionView(id, request, () => {
        currentRouteId = routeId;
        applyRouteTheme(routeId, routeId ?? puzzle?.id);
        const target = viewUrl(id, currentRouteId);
        if (updateHistory && location.pathname + location.search + location.hash !== target) history.pushState(null, '', target);
        pageNotice('');
        if (id === 'hints') updateClueDisclosure();
        if (id === 'account') accountLoad = account.open(options.reconnect, options.accountMode);
    });
    if (outcome !== 'accepted') return outcome;
    if (accountLoad) await accountLoad;
    return request === routeRequest ? 'accepted' : 'stale';
    } finally {
        if (intent === viewIntentId) { viewIntent = null; updateToolSelection(); }
        releaseOutgoing(); reconcileClock();
    }
}
let navigationNotice = '';
function pageNotice(text: string): void {
    if (navigationNotice && text !== navigationNotice) toasts.dismiss(navigationNotice);
    navigationNotice = text;
    el('view-status').textContent = '';
    if (text) toasts.show(text, 'error');
}
function noteServerTime(timestamp: string): void {
    const date = utcDateFromServer(timestamp);
    // An older request completing across midnight must not move Today back.
    if (!serverTodayId || date > serverTodayId)
        serverTodayId = date;
    renderPastGames();
}
let archiveListKey: string | null = null;
function stopArchiveWaves(): void {
    archiveWaveRequest++;
    archiveWaveObserver?.disconnect(); archiveWaveObserver = null;
    archiveWaveAbort?.abort(); archiveWaveAbort = null;
}
function loadArchiveWaves(): void {
    if (activeView !== 'past-games' || document.hidden || archiveWaveAbort) return;
    const tiles = pastList.querySelectorAll<HTMLAnchorElement>('.past-game-link:not([data-waveform="ready"])');
    if (!tiles.length) return;
    const turn = archiveWaveRequest, abort = new AbortController(); archiveWaveAbort = abort;
    const current = () => !abort.signal.aborted && turn === archiveWaveRequest && activeView === 'past-games' && !document.hidden;
    const render = (tile: HTMLAnchorElement) => {
        if (!current() || !tile.isConnected) return;
        try {
            const path = archivePath(archiveWaveCache[tile.dataset.puzzleId!]!);
            tile.querySelector('.past-game-trace')!.setAttribute('d', path);
            tile.dataset.waveform = 'ready';
            tile.toggleAttribute('data-wave-enter', !motionIsReduced());
            tile.setAttribute('aria-label', tile.dataset.label!);
        } catch {
            tile.dataset.waveform = 'unavailable';
            tile.setAttribute('aria-label', tile.dataset.label + '. Waveform preview unavailable; open the puzzle.');
        }
    };
    const start = async () => {
        // The single UTC-gated response holds only 96 small heights per past
        // recording. Full WAVs are still decoded when the player opens a puzzle.
        if (Array.from(tiles).some(tile => !Object.hasOwn(archiveWaveCache, tile.dataset.puzzleId!))) {
            const response = await fetch('/archive/waves.json', { credentials: 'omit', mode: 'same-origin', signal: abort.signal });
            if (!response.ok) throw new Error('Archive previews are unavailable.');
            const shapes = await response.json();
            if (!shapes || typeof shapes !== 'object' || Array.isArray(shapes)) throw new Error('Invalid archive previews.');
            if (!current()) return;
            archiveWaveCache = shapes;
        }
        if (!current()) return;
        if (typeof IntersectionObserver === 'undefined') { tiles.forEach(render); return; }
        archiveWaveObserver = new IntersectionObserver(entries => {
            for (const entry of entries) if (entry.isIntersecting) {
                archiveWaveObserver?.unobserve(entry.target);
                render(entry.target as HTMLAnchorElement);
            }
        }, { rootMargin: '160px' });
        tiles.forEach(tile => archiveWaveObserver!.observe(tile));
    };
    const timer = setTimeout(() => abort.abort(), 12000);
    void start().catch(() => {
        // Even partial/failed preview loads leave every game navigable.
        if (turn === archiveWaveRequest && activeView === 'past-games') {
            for (const tile of Array.from(tiles)) {
                tile.dataset.waveform = 'unavailable';
                tile.setAttribute('aria-label', tile.dataset.label + '. Waveform preview unavailable; open the puzzle.');
            }
        }
    }).finally(() => clearTimeout(timer));
}
function renderPastGames(): void {
    if (activeView !== 'past-games' || document.hidden) stopArchiveWaves();
    const isToday = puzzle ? puzzle.id === serverTodayId : currentRouteId === undefined;
    const todayLink = el('today-button'), pastLink = el('archive-button');
    todayLink.hidden = activeView !== 'daily' || !isToday;
    if (activeView === 'daily' && isToday) todayLink.setAttribute('aria-current', 'page'); else todayLink.removeAttribute('aria-current');
    if (activeView === 'past-games') pastLink.setAttribute('aria-current', 'page'); else pastLink.removeAttribute('aria-current');
    const supporting = activeView !== 'daily' || !isToday;
    const nextNavigationKey = activeView === 'daily' ? isToday ? 'today' : 'archive' : activeView;
    const title = el('guide-nav-title');
    if (navigationKey !== nextNavigationKey) {
        navigationAnimation?.cancel();
        title.hidden = !supporting;
        const labels: Record<string, string> = { 'past-games': 'Archive', 'how-to-play': 'How to play', hints: 'Hints', settings: 'Settings', leaderboard: 'Leaderboard', account: 'Sign in', profile: 'Profile', daily: 'Archive' };
        title.textContent = labels[activeView] ?? '';
        if (navigationKey && !motionIsReduced() && !document.hidden) {
            navigationAnimation = (supporting ? title : todayLink).animate?.(
                [{ opacity: .72 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
            void navigationAnimation?.finished.catch(() => {});
        }
        navigationKey = nextNavigationKey;
    }
    const back = el<HTMLAnchorElement>('stage-back');
    const toToday = activeView === 'daily' && !isToday;
    back.hidden = (activeView === 'daily' && !toToday) || (activeView === 'account' && completingAccountProfile);
    back.dataset.today = String(toToday);
    back.href = puzzleUrl(toToday ? undefined : currentRouteId);
    const backLabel = toToday || (!puzzle && !currentRouteId) ? 'Today' : 'Back to signal';
    el('past-games-back-today').hidden = isToday;
    el('stage-back-label').textContent = backLabel; back.setAttribute('aria-label', backLabel);
    const context = el('puzzle-meta');
    context.hidden = ['past-games', 'how-to-play', 'account', 'profile'].includes(activeView) || loading || !puzzle;
    if (puzzle) {
        const formatted = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(puzzle.date + 'T12:00:00Z'));
        const kind = document.createElement('span');
        kind.className = 'transmission-kind';
        kind.textContent = 'Transmission ';
        context.replaceChildren(`${formatted} · `, kind, String(puzzle.number).padStart(3, '0'));
    }
    if (activeView !== 'past-games' || !archiveItems || !serverTodayId)
        return;
    if (archiveItems.today !== serverTodayId) archiveItems = projectArchive(archiveItems.items, serverTodayId);
    const { entries, listKey } = archiveItems;
    // Keep the gallery's actual nodes and completed/pending previews across
    // ordinary view/header updates. Only a changed released projection rebuilds
    // it; selection is independent of the public recording/metadata identity.
    if (archiveListKey !== listKey) {
      stopArchiveWaves();
      archiveListKey = listKey;
      archiveLinks.clear();
      selectedArchiveLink = undefined;
      pastList.replaceChildren();
      for (const item of entries) {
        const link = document.createElement('a');
        link.href = item.href;
        link.className = 'past-game-link';
        link.dataset.puzzleId = item.id;
        link.dataset.label = `${item.title}, ${item.dateLabel}`;
        link.dataset.title = link.dataset.label;
        link.setAttribute('aria-label', link.dataset.label);
        archiveLinks.set(item.id, link);
        const svgNS = 'http://www.w3.org/2000/svg';
        const preview = document.createElementNS(svgNS, 'svg');
        preview.setAttribute('viewBox', '0 0 280 88'); preview.setAttribute('class', 'past-game-wave'); preview.setAttribute('aria-hidden', 'true'); preview.setAttribute('focusable', 'false');
        const baseline = document.createElementNS(svgNS, 'line');
        baseline.setAttribute('x1', '0'); baseline.setAttribute('x2', '280'); baseline.setAttribute('y1', '44'); baseline.setAttribute('y2', '44'); baseline.setAttribute('class', 'past-game-baseline');
        const trace = document.createElementNS(svgNS, 'path'); trace.setAttribute('class', 'past-game-trace');
        link.dataset.waveform = 'loading';
        preview.append(baseline, trace);
        const caption = document.createElement('span'); caption.className = 'past-game-caption'; caption.setAttribute('aria-hidden', 'true');
        const number = document.createElement('span'); number.className = 'past-game-number'; number.textContent = String(item.number).padStart(3, '0');
        const mark = document.createElement('span'); mark.className = 'past-game-progress'; mark.hidden = true;
        const icon = document.createElementNS(svgNS, 'svg'); icon.setAttribute('viewBox', '0 0 16 16'); icon.setAttribute('focusable', 'false');
        const symbol = document.createElementNS(svgNS, 'path'); icon.append(symbol); mark.append(icon);
        caption.append(number, mark); link.append(preview, caption);
        link.addEventListener('click', event => { if (ordinaryClick(event)) { event.preventDefault(); void navigate(item.id); } });
        pastList.append(link);
      }
    }
    const selectedLink = puzzle ? archiveLinks.get(puzzle.id) : undefined;
    if (selectedArchiveLink !== selectedLink) {
        selectedArchiveLink?.classList.remove('is-current'); selectedArchiveLink?.removeAttribute('aria-current');
        selectedLink?.classList.add('is-current'); selectedLink?.setAttribute('aria-current', 'page');
        selectedArchiveLink = selectedLink;
    }
    pastStatus.dataset.state = entries.length ? 'ready' : 'empty';
    pastStatus.textContent = entries.length ? `${entries.length} archived transmission${entries.length === 1 ? '' : 's'} · Newest first.` : 'No earlier transmissions yet. You can try the practice puzzle.';
    renderArchiveProgress(archiveProgress.snapshot());
    loadArchiveWaves();
}
function renderArchiveProgress(state: ArchiveProgressState): void {
    const labels = { started: 'Started', solved: 'Solved', lost: 'Lost signal' };
    const icons = { started: 'M8 2a6 6 0 1 1-6 6M8 2v6H2', solved: 'M3 8l3 3 7-7', lost: 'M4 4l8 8M12 4l-8 8' };
    for (const link of archiveLinks.values()) {
        const progress = state.phase === 'ready' ? state.attempts.get(link.dataset.puzzleId!) : undefined;
        const label = `${link.dataset.title}${progress ? '. ' + labels[progress] : ''}`;
        if (link.dataset.label !== label) link.dataset.label = label;
        const description = label + (link.dataset.waveform === 'unavailable' ? '. Waveform preview unavailable; open the puzzle.' : '');
        if (link.getAttribute('aria-label') !== description) link.setAttribute('aria-label', description);
        const mark = link.querySelector<HTMLElement>('.past-game-progress');
        if (!mark || mark.dataset.progress === progress) continue;
        mark.hidden = !progress;
        if (progress) {
            mark.dataset.progress = progress; mark.title = labels[progress];
            mark.querySelector('path')!.setAttribute('d', icons[progress]);
        } else { delete mark.dataset.progress; mark.removeAttribute('title'); }
    }
    pastProgressStatus.hidden = state.phase !== 'unavailable';
    pastProgressStatus.textContent = state.phase === 'unavailable' ? 'Your saved progress could not be loaded.' : '';
    pastProgressRetry.hidden = state.phase !== 'unavailable';
}
function openArchiveIndex(): Promise<void> {
    if (archiveOpening && archiveAbort && !archiveAbort.signal.aborted) return archiveOpening;
    const read = refreshPastGames();
    archiveOpening = read;
    void read.finally(() => { if (archiveOpening === read) archiveOpening = null; });
    return read;
}
async function refreshPastGames(): Promise<void> {
    stopArchiveWaves();
    const request = ++archiveRequest;
    archiveAbort?.abort();
    const abort = new AbortController(); archiveAbort = abort;
    const reader = new DailyClient({ fetchImpl: (url, init) => fetch(url, { ...init, signal: abort.signal }) });
    pastList.setAttribute('aria-busy', 'true');
    pastStatus.textContent = 'Loading the archive…';
    pastStatus.dataset.state = 'loading';
    pastRetry.hidden = true;
    try {
        const data = await reader.getArchive();
        if (request !== archiveRequest)
            return;
        const date = utcDateFromServer(data.serverTime);
        // Validate/project before accepting new data, keeping a retryable error
        // rather than guessing the date from the player's computer clock.
        archiveItems = projectArchive(data.puzzles, date);
        if (activeView === 'past-games') stageLayout.change(() => noteServerTime(data.serverTime));
        else noteServerTime(data.serverTime);
    }
    catch {
        if (request === archiveRequest && !abort.signal.aborted) {
            pastStatus.textContent = 'The archive could not be loaded. Please try again.';
            pastStatus.dataset.state = 'error';
            pastRetry.hidden = false;
        }
    }
    finally {
        reader.dispose();
        if (request === archiveRequest) { pastList.removeAttribute('aria-busy'); archiveAbort = null; }
    }
}
// Prefer sound, while the browser retains control over first-visit autoplay.
sound.checked = soundPreference.enabled;
let audioBlocked = false, audioGestureTried = false, syncingSound = false;
function settingsSoundCopy(): string {
    return sound.checked && audioBlocked ? 'Tap to let your browser play sound.' : '';
}
el('settings-status').textContent = settingsSoundCopy();
sound.addEventListener('change', () => {
    soundPreference.setEnabled(sound.checked); audioBlocked = false;
    if (!sound.checked || activeView === 'daily') motion?.setSoundEnabled(sound.checked);
    syncingSound = true;
    const welcomeSound = el<HTMLInputElement>('tutorial-sound'); welcomeSound.checked = sound.checked;
    welcomeSound.dispatchEvent(new Event('change')); syncingSound = false;
    refreshToolAvailability(); el('settings-status').textContent = settingsSoundCopy();
    toasts.show(sound.checked ? 'Sound on.' : 'Sound off.');
});
function sendActivity(state: 'resume' | 'heartbeat' | 'pause'): void {
    const current = client, turn = epoch;
    if (!current?.hasActiveAttempt) return;
    void current.activity(state, { keepalive: state === 'pause' }).catch(error => {
        if (turn !== epoch || current !== client) return;
        if (error instanceof DailyClientError && error.code === 'ACTIVITY_LEASE_CONFLICT') {
            clockSuspended = true; activityLeaseBlocked = true; playClock.pause();
            sync(current.snapshot());
        }
    });
}
function reconcileClock(): void {
    const shouldRun = canRunDailyClock();
    if (shouldRun && !playClock.running) { playClock.resume(); sendActivity('resume'); }
    else if (!shouldRun && playClock.running) { playClock.pause(); sendActivity('pause'); }
}
function resumeClock(): void { clockSuspended = false; reconcileClock(); }
function elapsed(): number { reconcileClock(); return playClock.seconds; }
function stopClock(): void { clockSuspended = true; reconcileClock(); client?.setElapsedSeconds(playClock.seconds); }
function updateTimer(seconds: number): void {
    const timer = el<HTMLTimeElement>('puzzle-timer'), display = formatElapsed(seconds);
    const duration = formatElapsedDuration(seconds), timerLabel = `Elapsed time ${display}`;
    if (timer.textContent !== display) timer.textContent = display;
    if (timer.dateTime !== duration) timer.dateTime = duration;
    if (timer.getAttribute('aria-label') !== timerLabel) timer.setAttribute('aria-label', timerLabel);
}
function updateAttemptStatus(snapshot = client?.snapshot()): void {
    const progress = snapshot?.progress;
    const session = el('puzzle-session-status'), hidden = !received || !progress;
    if (session.hidden !== hidden) session.hidden = hidden;
    if (!progress) return;
    const terminal = progress.status === 'solved' || isAttemptFailed(progress);
    updateTimer(terminal ? progress.elapsedSeconds : elapsed());
    const budget = mistakeBudget(progress);
    const counter = el('mistakes-status');
    if (counter.textContent !== budget.label) counter.textContent = budget.label;
    const segments = el('mistake-segments');
    if (segments.title !== budget.label) segments.title = budget.label;
    segments.querySelectorAll<HTMLElement>('.signal-segment').forEach((segment, index) => {
        const spent = String(index >= budget.remaining);
        if (segment.dataset.spent !== spent) segment.dataset.spent = spent;
    });
    const state = budget.failed ? 'failed' : progress.status === 'solved' ? 'complete' : 'active';
    if (segments.dataset.state !== state) segments.dataset.state = state;
}
let gameplayNotice = '';
function message(text: string, kind = 'info'): void {
    if (gameplayNotice && text !== gameplayNotice) toasts.dismiss(gameplayNotice);
    gameplayNotice = text;
    feedback.textContent = ''; feedback.dataset.kind = kind;
    if (text) toasts.show(text, kind === 'error' ? 'error' : 'info');
}
function report(error: unknown): void {
    el('account-reconnect-button').hidden = !needsAccountSignIn(error);
    if (needsAccountSignIn(error)) {
        message('Sign in again to reconnect your profile. Your saved puzzles and waiting guesses stay here.', 'error');
    }
    else if (error instanceof DailyClientError && error.code === 'REVISION_CONFLICT') {
        undoStack = [];
        message(client?.snapshot().progress?.status === 'solved' ? 'This transmission was completed in another tab. The saved message is shown.' : 'Progress changed in another tab. The latest saved attempt is shown. You can restore your unsaved guesses below.', 'error');
        // sync() has already adopted the authoritative clock and lease.
    }
    else if (error instanceof DailyClientError && error.status === 429)
        message(`Too many requests. Please wait ${error.retryAfter ?? 60} seconds, then try again.`, 'error');
    else
        message(error instanceof DailyClientError ? error.message : 'The station could not be reached. Your current guesses are still on this page.', 'error');
}
function sync(snapshot: DailySnapshot): void {
    if (loading || !snapshot.progress || snapshot.puzzle?.id !== puzzle?.id)
        return;
    const failed = isAttemptFailed(snapshot.progress), wasEditable = inputCanEdit;
    if (failed) selected = '';
    if (failed || snapshot.progress.status === 'solved') activityLeaseBlocked = false;
    inputCanEdit = snapshot.progress.status === 'in_progress' && !failed && !snapshot.actionPending && !activityLeaseBlocked;
    if (snapshot.progress.status !== 'solved' && resultPresentation !== 'none') {
        clearResultPresentation();
        grid.hidden = false; grid.inert = false; wave.setAttribute('hidden', '');
        instruction.hidden = !received;
        if (!failed) {
            title.textContent = 'Decipher the transmission.';
            status.textContent = '';
        }
    }
    if (snapshot.saveStatus === 'conflict') {
        if (client?.activityOwnedElsewhere()) { activityLeaseBlocked = true; clockSuspended = true; playClock.pause(); }
        undoStack = [];
        message(snapshot.progress.status === 'solved' ? 'This transmission was completed in another tab. The saved message is shown.' : 'Progress changed in another tab. The latest saved attempt is shown. You can restore your unsaved guesses below.', 'error');
        retryButton.hidden = true;
        if (conflictRevision !== snapshot.progress.revision) {
            conflictRevision = snapshot.progress.revision;
            playClock.replace(snapshot.progress.elapsedSeconds, snapshot.progress.timing?.totalMilliseconds);
            resumeClock();
        }
    }
    const progress = snapshot.progress, locked = progress.lockedMappings;
    const hintRecovery = hintRetryDecision(hintRetry, progress, { actionPending: snapshot.actionPending, busy, leaseBlocked: activityLeaseBlocked });
    hintRetry = hintRecovery.request;
    inputs.forEach(input => {
        const cipher = input.dataset.cipher!;
        const given = Object.hasOwn(locked, cipher);
        const displayValue = snapshot.mappings[cipher] ?? '';
        const disabled = given || busy || snapshot.actionPending || progress.status === 'solved' || failed || activityLeaseBlocked;
        if (input.disabled !== disabled) input.disabled = disabled;
        puzzleInput.setValue(input, displayValue);
        const cell = input.parentElement!, starter = Object.hasOwn(puzzle!.starters, cipher);
        cell.classList.toggle('locked', given);
        cell.classList.toggle('hinted', given && !starter);
        cell.classList.toggle('selected', cipher === selected);
        const judgement = letterFeedback(progress, snapshot.mappings, cipher);
        if (cell.dataset.feedback !== judgement) cell.dataset.feedback = judgement;
        const lock = input.nextElementSibling!;
        const mark = given ? (starter ? 'given' : 'hint') : judgement === 'correct' ? '✓' : judgement === 'incorrect' ? '×' : judgement === 'pending' ? '·' : '';
        if (lock.textContent !== mark) lock.textContent = mark;
        const verdict = judgement === 'correct' ? ', correct' : judgement === 'incorrect' ? ', incorrect' : judgement === 'pending' ? ', checking' : '';
        const label = `Coded ${cipher}, ${given ? 'locked ' : ''}${displayValue || 'blank'}${verdict}, word ${input.dataset.word}, letter ${input.dataset.position}`;
        if (input.getAttribute('aria-label') !== label) input.setAttribute('aria-label', label);
    });
    puzzleInput.refresh();
    hintButton.disabled = busy || snapshot.actionPending || progress.hintUsed || progress.status === 'solved' || failed || activityLeaseBlocked;
    hintButton.textContent = progress.hintUsed ? 'Letter revealed' : 'Reveal a letter';
    el('hint-use-note').textContent = progress.hintUsed ? 'Your letter hint is marked on this result.'
        : progress.status === 'solved' || failed ? 'This attempt is complete.' : 'Reveals one letter. Marked on your result.';
    updateClueDisclosure(snapshot);
    refreshToolAvailability(snapshot);
    updateAttemptStatus(snapshot);
    if (received) document.body.dataset.dailyState = failed ? 'failed' : progress.status === 'solved' ? 'solved' : 'deciphering';
    if (failed && received) {
        playClock.replace(progress.elapsedSeconds, progress.timing?.totalMilliseconds);
        instruction.hidden = true;
        title.textContent = 'Transmission lost.';
        status.textContent = 'Five incorrect guesses. This attempt is complete.';
        if (wasEditable && activeView === 'daily' && !document.hidden && !document.querySelector('dialog[open]')) el('daily-view').focus({ preventScroll: true });
        if (activeView === 'daily' && !snapshot.actionPending) revealInlineResults(false);
    }
    const labels = { idle: '', saving: '', saved: '', error: 'Not saved — your guesses are still on this page.', conflict: 'Latest saved progress loaded from another tab.' };
    saveStatus.textContent = labels[snapshot.saveStatus];
    saveStatus.hidden = !received || !labels[snapshot.saveStatus];
    restoreDraft.hidden = !snapshot.recoverableDraft || progress.status === 'solved' || failed;
    restoreDraft.disabled = busy || snapshot.actionPending || activityLeaseBlocked;
    if (snapshot.saveStatus === 'saved')
        retryButton.hidden = true;
    if (snapshot.saveStatus === 'error') {
        retryButton.hidden = false;
        retryAction = hintRetry ? retryHintAction : async () => { await client?.flush({ force: true }); retryButton.hidden = true; message(''); };
    }
    // Activity/save acknowledgements must not erase an explicitly failed hint
    // action. It still needs its own retry even when guesses are durable.
    if (hintRecovery.request) {
        retryButton.hidden = !hintRecovery.visible;
        if (hintRecovery.visible) { retryButton.textContent = 'Try again'; retryAction = retryHintAction; }
    }
    if (activityLeaseBlocked && client) {
        const current = client, turn = epoch;
        message('This attempt is active on another device. Continue here to take over its timer.');
        retryButton.hidden = false; retryButton.textContent = 'Continue here';
        retryAction = async () => {
            await current.activity('resume');
            if (turn !== epoch || current !== client) return;
            activityLeaseBlocked = false; clockSuspended = false;
            if (canRunDailyClock()) playClock.resume(); else sendActivity('pause');
            retryButton.hidden = true; retryButton.textContent = 'Try again'; message('');
            sync(current.snapshot()); reconcileClock();
        };
    }
    // Automatic guesses report asynchronously through this snapshot. Surface
    // an Auth refusal immediately, without waiting for another action or timer.
    if (needsAccountSignIn(snapshot.error)) {
        retryButton.hidden = true;
        report(snapshot.error);
    } else if (snapshot.saveStatus === 'saved') el('account-reconnect-button').hidden = true;
    if (progress.status === 'solved' && received)
        showSolved(snapshot, (automaticReveal || replayingOpening) && !skipResultOnSettle && snapshot.saveStatus !== 'conflict');
}
function renderGrid(): void {
    grid.replaceChildren();
    inputs = [];
    targets = [];
    undoStack = [];
    for (const [wordIndex, word] of ciphertext.split(' ').entries()) {
        const group = document.createElement('div');
        group.className = 'puzzle-word';
        group.dataset.longWord = String(word.length > 10);
        group.style.setProperty('--letter-count', String(word.length));
        for (const [letterIndex, cipher] of [...word].entries()) {
            const cell = document.createElement('label');
            cell.className = 'letter-cell';
            const character = document.createElement('span');
            character.className = 'cipher-character';
            character.textContent = cipher;
            character.setAttribute('aria-hidden', 'true');
            const input = document.createElement('input');
            input.type = 'text';
            input.className = 'answer-input';
            input.maxLength = 1;
            input.dataset.cipher = cipher;
            input.dataset.word = String(wordIndex + 1);
            input.dataset.position = String(letterIndex + 1);
            input.autocomplete = 'off';
            input.spellcheck = false;
            input.autocapitalize = 'characters';
            input.inputMode = 'text';
            input.setAttribute('autocorrect', 'off');
            const lock = document.createElement('span');
            lock.className = 'lock-label';
            lock.setAttribute('aria-hidden', 'true');
            cell.append(character, input, lock);
            group.append(cell);
            inputs.push(input);
            targets.push(character);
        }
        grid.append(group);
    }
    grid.hidden = false;
    if (client)
        sync(client.snapshot());
}
function edit(input: HTMLInputElement, nextValue: string): boolean {
    suppressWelcome();
    if (!client || busy || !received || activeView !== 'daily') return false;
    const current = client.snapshot(), cipher = input.dataset.cipher!, value = nextValue.toUpperCase();
    if (current.actionPending || current.progress?.status !== 'in_progress' || Object.hasOwn(current.progress.lockedMappings, cipher)) {
        sync(current); return false;
    }
    if (!/^[A-Z]?$/.test(value)) {
        sync(current);
        message('Enter one letter from A to Z.', 'error');
        return false;
    }
    const duplicate = Object.entries(current.mappings).find(([key, guess]) => key !== cipher && value && guess === value);
    if (duplicate) {
        sync(current);
        message(`${value} is already assigned to coded ${duplicate[0]}. Clear that guess first.`, 'error');
        return false;
    }
    if ((current.mappings[cipher] ?? '') === value) {
        sync(current);
        return true;
    }
    undoStack.push({ ...current.mappings });
    if (undoStack.length > 80)
        undoStack.shift();
    try {
        automaticReveal = true; skipResultOnSettle = false;
        if (!client.guess(cipher, value, elapsed())) { undoStack.pop(); sync(current); return false; }
        message('');
        instruction.textContent = 'Letters are checked as you type. Five incorrect guesses end the attempt.';
        return true;
    }
    catch (error) {
        sync(current);
        report(error);
        return false;
    }
}
function undo(): void {
    if (!client || busy)
        return;
    const snapshot = client.snapshot();
    if (snapshot.actionPending || snapshot.progress?.status === 'solved' || isAttemptFailed(snapshot.progress))
        return;
    const previous = undoStack.pop();
    if (!previous)
        return;
    automaticReveal = true; skipResultOnSettle = false;
    client.setMappings({ ...previous, ...snapshot.progress?.lockedMappings }, elapsed());
    message('');
}
function phase(phase: TransmissionPhase): void {
    stage.dataset.phase = phase;
    if (restoring)
        return;
    document.body.dataset.dailyState = 'receiving';
    if (puzzle?.id !== serverTodayId && !replayingOpening) {
        title.textContent = 'Opening archived transmission';
        status.textContent = '';
        return;
    }
    if (phase === 'receiving') {
        title.textContent = puzzle?.id === serverTodayId ? 'Receiving today’s transmission' : 'Receiving the archived transmission';
        status.textContent = 'The sound carries a hidden message.';
    }
    if (phase === 'recovering') {
        title.textContent = 'Signal received.';
        status.textContent = 'Now recover the coded letters.';
    }
    if (phase === 'arranging') {
        title.textContent = 'The letters are here.';
        status.textContent = 'Their meaning is yours to uncover.';
    }
}
function cancelInlineAnimations(): void {
    inlineAnimations.forEach(animation => animation.cancel()); inlineAnimations = [];
    comparisonTravel?.cancel(); comparisonTravel = null;
}
function clearResultPresentation(): void {
    resultHandoff.cancel(); freshResultKey = '';
    results.cancel(); inlineGeneration++; inlineResultKey = '';
    cancelInlineAnimations();
    el('results-view').hidden = true; delete el('results-view').dataset.pending; el('daily-view').classList.remove('has-inline-result');
    const wasAnimating = resultPresentation === 'animating';
    resultGeneration++; resolution.cancel(); resultPresentation = 'none'; resultKey = '';
    grid.removeAttribute('aria-hidden');
    if (wasAnimating) busy = false;
    skipButton.hidden = true;
    el('solved-panel').hidden = true;
    stage.removeAttribute('data-resolution');
}
function revealInlineResults(animate: boolean): void {
    const progress = client?.snapshot().progress;
    if (!puzzle || activeView !== 'daily' || (!isAttemptFailed(progress ?? null) && progress?.status !== 'solved')) return;
    const key = `${epoch}:${puzzle.id}:${progress?.status}:${isAttemptFailed(progress ?? null)}`;
    if ((inlineResultKey === key && !el('results-view').hidden) || el('results-view').dataset.pending === key) return;
    const surface = el('results-view'), generation = ++inlineGeneration;
    surface.hidden = false; surface.dataset.pending = key; delete surface.dataset.returningResult;
    void results.open({ puzzleId: puzzle.id, number: puzzle.number }).then(async () => {
        if (generation !== inlineGeneration || activeView !== 'daily') return;
        cancelInlineAnimations();
        if (animate && surface.dataset.solvedResult && !motionIsReduced() && !document.hidden) {
            inlineAnimations = [stage, el('puzzle-session-status'), el('game-assistance')].filter(node => !node.hidden)
                .map(node => node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: 'ease-in', fill: 'forwards' }));
            await Promise.all(inlineAnimations.map(animation => animation.finished.catch(() => {})));
            if (generation !== inlineGeneration || activeView !== 'daily') return;
            cancelInlineAnimations();
        }
        const moving = animate && !motionIsReduced() && !document.hidden;
        const board = surface.parentElement!;
        const previousHeight = moving ? board.getBoundingClientRect().height : 0;
        delete surface.dataset.pending; inlineResultKey = key;
        el('daily-view').classList.add('has-inline-result');
        if (animate && surface.dataset.solvedResult && !document.hidden && document.activeElement === el('daily-view'))
            el('results-heading').focus({ preventScroll: true });
        if (!moving) return;
        const timing = { duration: 360, easing: 'cubic-bezier(.22,.61,.36,1)' };
        const nextHeight = board.getBoundingClientRect().height;
        if (Math.abs(previousHeight - nextHeight) > 1) {
            inlineAnimations.push(board.animate([{ height: previousHeight + 'px' }, { height: nextHeight + 'px' }], timing));
        }
        const animation = surface.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'translateY(0)' }], timing);
        inlineAnimations.push(animation); void animation.finished.catch(() => {});
    });
}
function confirmedMessage(snapshot: DailySnapshot): string {
    const progress = snapshot.progress;
    if (progress?.status !== 'solved' || progress.puzzleId !== puzzle?.id) throw new Error('No confirmed message.');
    const authoritative = { ...progress.mappings, ...progress.lockedMappings };
    return [...ciphertext].map(letter => {
        if (letter === ' ') return ' ';
        const value = authoritative[letter];
        if (!/^[A-Z]$/.test(value ?? '')) throw new Error('The saved message is incomplete.');
        return value;
    }).join('');
}
function finishSolvedPresentation(focus: boolean): void {
    resultPresentation = 'complete'; busy = false; skipButton.hidden = true;
    instruction.hidden = true;
    title.textContent = 'Message deciphered.'; status.textContent = '';
    refreshToolAvailability();
    if (focus && activeView === 'daily' && !document.hidden && !document.querySelector('dialog[open]')) el('daily-view').focus({ preventScroll: true });
    if (freshResultKey === resultKey && activeView === 'daily' && !document.hidden) {
        freshResultKey = ''; resultHandoff.arm(resultKey);
    } else if (activeView === 'daily') revealInlineResults(false);
}
function showSolved(snapshot: DailySnapshot, animate = false, force = false): void {
    if (!puzzle || snapshot.progress?.status !== 'solved' || snapshot.puzzle?.id !== puzzle.id) return;
    let plaintext: string;
    try { plaintext = confirmedMessage(snapshot); }
    catch { message('The saved message could not be displayed. Please reload the game.', 'error'); return; }
    const key = `${epoch}:${puzzle.id}:${plaintext}`;
    if (!force && resultPresentation !== 'none' && resultKey === key) return;
    cancelHintAnimations();
    const fresh = !force && eligibleFreshResult({ userInitiated: automaticReveal, restoring, replaying: replayingOpening,
        conflict: snapshot.saveStatus === 'conflict', visible: !document.hidden, daily: activeView === 'daily' });
    automaticReveal = false;
    clearResultPresentation(); resultKey = key;
    freshResultKey = fresh ? key : '';
    playClock.replace(snapshot.progress.elapsedSeconds, snapshot.progress.timing?.totalMilliseconds);
    title.textContent = 'Message deciphered.';
    status.textContent = '';
    instruction.hidden = true;
    receiveButton.hidden = true; el('receiver-controls').hidden = true;
    if (snapshot.saveStatus !== 'conflict') message('');
    const play = animate && snapshot.saveStatus !== 'conflict' && activeView === 'daily' && !document.hidden && !motionIsReduced() && !skipResultOnSettle && !!recording;
    if (!play) { resolution.show(plaintext); finishSolvedPresentation(animate || fresh); return; }
    resultPresentation = 'animating'; busy = true;
    wave.setAttribute('aria-label', 'Recovered transmission waveform');
    skipButton.textContent = 'Skip reveal'; skipButton.hidden = false; refreshToolAvailability();
    const generation = resultGeneration, turn = epoch;
    void resolution.play(recording!, ciphertext, plaintext).then(outcome => {
        if (generation !== resultGeneration || turn !== epoch || client?.snapshot().progress?.status !== 'solved') return;
        if (outcome.status !== 'settled') resolution.show(plaintext);
        finishSolvedPresentation(true);
    });
}
function settleResultBeforeLeaving(): void {
    if (resultPresentation === 'animating' && client?.snapshot().progress?.status === 'solved') showSolved(client.snapshot(), false, true);
}
function settled(): void {
    if (received)
        return;
    received = true;
    busy = false;
    main.classList.add('has-signal');
    intro.hidden = true;
    wave.setAttribute('hidden', '');
    grid.hidden = false;
    grid.inert = false;
    skipButton.hidden = true;
    receiveButton.hidden = true;
    replayButton.hidden = false;
    openingReplay.hidden = false;
    sound.disabled = false;
    instruction.hidden = false;
    el('receiver-controls').hidden = true;
    refreshToolAvailability();
    title.textContent = 'Decipher the transmission.';
    status.textContent = '';
    instruction.textContent = 'Choose a blank and type. Matching codes change together; five incorrect guesses end the attempt.';
    if (client) {
        const s = client.snapshot();
        sync(s);
        resumeClock();
        if (activeView === 'daily' && !restoring && !replayingOpening) {
            client.setMappings(s.mappings, elapsed());
            void client.flush().catch(report);
        }
    }
    updateAttemptStatus();
    // Automatic arrival never steals focus or opens a mobile keyboard.
    if (activeView === 'daily' && focusAfterReceive && !restoring && matchMedia('(pointer:fine)').matches)
        inputs.find(input => !input.disabled)?.focus({ preventScroll: true });
    offerWelcomeAfterOpening();
}
async function receive(options: { opening?: boolean; replay?: boolean; focus?: boolean } = {}): Promise<void> {
    if (!client || !recording || !puzzle || busy)
        return;
    const turn = epoch;
    const archiveEntry = puzzle.id !== serverTodayId && !options.replay && !restoring;
    if (received)
        stopClock();
    clearResultPresentation();
    grid.hidden = false; grid.inert = false;
    wave.setAttribute('aria-label', archiveEntry ? 'The archived audio waveform' : 'The incoming audio waveform');
    skipButton.textContent = archiveEntry ? 'Skip transition' : 'Skip intro';
    skipResultOnSettle = restoring || motionIsReduced() || document.hidden;
    replayingOpening = Boolean(options.replay);
    audioBlocked = false; audioGestureTried = false;
    focusAfterReceive = Boolean(options.focus);
    busy = true;
    document.body.dataset.dailyState = 'receiving';
    received = false;
    cancelHintAnimations(); el('game-assistance').hidden = true;
    refreshToolAvailability();
    intro.hidden = true;
    receiveButton.hidden = true;
    skipButton.hidden = false;
    sound.disabled = false;
    openingReplay.hidden = true;
    replayButton.hidden = true;
    el('receiver-controls').hidden = true;
    instruction.hidden = true;
    clue.hidden = true;
    el('solved-panel').hidden = true;
    retryButton.hidden = true;
    message('');
    if (!options.replay)
        renderGrid();
    else if (client)
        sync(client.snapshot());
    motion?.dispose();
    motion = new TransmissionController({ stage, wave, trace, glyphLayer: el('glyph-layer'), grid,
        halo: document.getElementById('signal-halo') as unknown as SVGPathElement,
        point: document.getElementById('signal-point') as unknown as SVGCircleElement,
        ticks: document.getElementById('signal-ticks') as unknown as SVGPathElement }, { onPhase: p => { if (turn === epoch)
            phase(p); }, onSettled: () => { if (turn === epoch)
            settled(); }, onAudioError: () => { if (turn === epoch) {
            audioBlocked = true;
            el('settings-status').textContent = settingsSoundCopy();
            refreshToolAvailability();
        } } });
    let skippedOpening = false;
    if (activeView === 'daily' && !restoring && !archiveEntry && options.opening !== false) {
        title.textContent = '';
        status.textContent = '';
        const result = await arrival.play({ reducedMotion: motionIsReduced() || document.hidden });
        if (turn !== epoch || result === 'cancelled')
            return;
        skippedOpening = result === 'skipped';
    }
    else {
        document.body.dataset.arrival = 'ready';
        revealStation();
    }
    refreshToolAvailability();
    const outcome = await motion.receive(recording, ciphertext, targets, {
        presentation: archiveEntry ? 'archive' : 'live',
        sound: activeView === 'daily' && !restoring && !archiveEntry && sound.checked && !document.hidden,
        volume: .13, reducedMotion: activeView !== 'daily' || restoring || skippedOpening || motionIsReduced() || undefined,
    });
    if (turn !== epoch)
        return;
    replayingOpening = false;
    if (outcome.status === 'error') {
        document.body.dataset.dailyState = 'error';
        busy = false;
        received = false;
        grid.hidden = true;
        skipButton.hidden = true;
        receiveButton.hidden = false;
        receiveButton.disabled = false;
        sound.disabled = false;
        el('receiver-controls').hidden = false;
        refreshToolAvailability();
        title.textContent = 'The transmission could not be recovered.';
        status.textContent = 'Try receiving the signal again.';
        message('The audio did not pass the receiver’s integrity checks.', 'error');
    }
}
async function readPuzzle(current: DailyClient, id: string | undefined, isCurrent: () => boolean) {
    const metadata = id ? await current.getPuzzle(id) : await current.getToday();
    if (!isCurrent()) return null;
    const packet = await current.getAudio(metadata.puzzle);
    if (!isCurrent()) return null;
    const recording = new TransmissionRecording(packet);
    if (!/^[A-Z]+(?: [A-Z]+)*$/.test(recording.ciphertext)) throw new Error('Unexpected puzzle characters.');
    const progress = await current.openPuzzle(metadata.puzzle, recording.ciphertext);
    return { metadata, recording, progress };
}
async function loadPuzzle(id?: string, historyMode: HistoryMode = 'none', viewAfterLoad: PageView = 'daily'): Promise<LoadOutcome> {
    const request = beginRoute(), previous = client; pageTransition.cancel();
    // Replaying the opening hides the board but can still have unsaved edits.
    if (previous?.snapshot().progress) {
        stopClock();
        const releaseOutgoing = pageInteraction.hold(el(viewPanels[activeView]));
        try {
            await flushForRoute(previous, request);
        }
        catch (error) {
            if (request !== routeRequest)
                return 'stale';
            report(error);
            resumeClock();
            return 'blocked';
        } finally { releaseOutgoing(); reconcileClock(); }
    }
    if (request !== routeRequest)
        return 'stale';
    const current: DailyClient = new DailyClient({ automatic: true, onChange: snapshot => { if (client === current) sync(snapshot); } });
    const fromGallery = activeView === 'past-games' && viewAfterLoad === 'daily' && !!id && archiveLinks.has(id);
    let prepared: Awaited<ReturnType<typeof readPuzzle>> = null, preparationFailure: { error: unknown } | undefined;
    if (fromGallery) {
        // Keep the gallery and its navigation in place while opening the chosen saved attempt.
        const ready = await prepareDestination(request, 'Opening the transmission…', () => current.dispose(), async isCurrent => {
            try {
                prepared = await readPuzzle(current, id, isCurrent);
                if (prepared && isCurrent()) await current.enableAutomatic();
            } catch (error) { preparationFailure = { error }; }
        });
        if (!ready || request !== routeRequest) { current.dispose(); return 'stale'; }
    }
    const galleryBounds = fromGallery ? stageLayout.capture() : undefined;
    const turn = ++epoch;
    hintRetry = null;
    clearResultPresentation(); automaticReveal = false;
    deferredReception = viewAfterLoad !== 'daily';
    currentRouteId = id;
    applyRouteTheme(id);
    loading = true;
    activityLeaseBlocked = false;
    retryButton.textContent = 'Try again';
    document.body.dataset.dailyState = 'loading';
    delete el('daily-view').dataset.sessionRepair;
    received = false;
    closeToolDialogs();
    if (viewAfterLoad === 'leaderboard') community.beginPuzzle();
    commitView(viewAfterLoad, viewAfterLoad === 'daily');
    if (historyMode !== 'none') {
        const target = puzzleUrl(id);
        if (location.pathname + location.search + location.hash !== target)
            history[historyMode === 'push' ? 'pushState' : 'replaceState'](null, '', target);
    }
    arrival.cancel();
    document.body.dataset.arrival = viewAfterLoad === 'daily' ? 'loading' : 'ready';
    received = false;
    busy = false;
    restoring = false;
    replayingOpening = false;
    previous?.dispose();
    motion?.dispose();
    motion = null;
    conflictRevision = null;
    client = current;
    puzzle = null;
    recording = null;
    ciphertext = '';
    undoStack = [];
    inputs = [];
    targets = [];
    renderPastGames();
    main.classList.remove('has-signal');
    grid.hidden = true;
    grid.replaceChildren();
    el('glyph-layer').replaceChildren();
    wave.removeAttribute('hidden');
    wave.style.opacity = '1';
    trace.setAttribute('d', 'M 0 60 L 640 60');
    trace.style.strokeDasharray = 'none';
    trace.style.strokeDashoffset = '0';
    intro.hidden = false;
    el('receiver-controls').hidden = true;
    receiveButton.hidden = true;
    receiveButton.disabled = true;
    replayButton.hidden = true;
    openingReplay.hidden = true;
    skipButton.hidden = true;
    sound.disabled = false;
    ['clue', 'letter-hint', 'game-assistance', 'instruction', 'solved-panel', 'unavailable', 'restore-draft', 'retry-button', 'account-reconnect-button'].forEach(key => el(key).hidden = true);
    title.textContent = 'Connecting to the station…';
    status.textContent = '';
    saveStatus.textContent = '';
    saveStatus.hidden = false;
    el('puzzle-session-status').hidden = true;
    message('');
    try {
        if (preparationFailure) throw preparationFailure.error;
        const loaded = prepared ?? await readPuzzle(current, id, () => turn === epoch);
        if (!loaded || turn !== epoch) return 'stale';
        const { metadata, recording: loadedRecording, progress } = loaded;
        captureSessionKind(current);
        puzzle = metadata.puzzle;
        applyRouteTheme(id, puzzle.id);
        recording = loadedRecording;
        ciphertext = loadedRecording.ciphertext;
        noteServerTime(metadata.serverTime);
        if (puzzle.id === serverTodayId)
            newSignalAvailable = false;
        nextReset = Date.now() + (Date.parse(metadata.nextResetAt) - Date.parse(metadata.serverTime));
        if (activeView === 'daily') document.title = dailyDocumentTitle();
        syncPublicPuzzleMetadata();
        const clueLabel = document.createElement('strong');
        clueLabel.textContent = 'The clue';
        const clueCopy = document.createElement('span'); clueCopy.className = 'clue-copy';
        for (const token of puzzle.clue.split(/(\s+)/)) {
            if (!token.trim()) clueCopy.append(document.createTextNode(token));
            else { const word = document.createElement('span'); word.dataset.clueWord = ''; word.textContent = token; clueCopy.append(word); }
        }
        clue.replaceChildren(clueLabel, clueCopy);
        playClock.replace(current.snapshot().elapsedSeconds, current.snapshot().progress?.timing?.totalMilliseconds);
        clockSuspended = true;
        // Capture before settled() writes the automatic received-attempt save.
        welcomeVisit ??= new WelcomeVisit({ initialRoute: initialView === 'daily' ? 'daily' : initialView === 'how-to-play' ? 'how-to-play' : 'past-games',
            existingProgress: progress.revision > 0 || progress.status === 'solved',
            returningSession: firstSessionWasExisting !== false,
            readSeen: readWelcomeMarker, writeSeen: writeWelcomeMarker });
        if (viewAfterLoad !== 'daily') {
            loading = false; clockSuspended = true;
            document.body.dataset.arrival = 'ready';
            renderPastGames(); sync(current.snapshot()); refreshToolAvailability();
            return 'accepted';
        }
        if (!fromGallery) await current.enableAutomatic();
        if (turn !== epoch) return 'stale';
        playClock.replace(current.snapshot().progress!.elapsedSeconds, current.snapshot().progress!.timing?.totalMilliseconds);
        loading = false; renderPastGames();
        restoring = progress.revision > 0 || progress.status === 'solved';
        receiveButton.disabled = restoring;
        const reception = receive({ opening: !restoring });
        if (galleryBounds) stageLayout.settleFrom(galleryBounds);
        await reception;
        if (turn === epoch) restoring = false;
        if (turn === epoch)
            retryAction = async () => { await loadPuzzle(id); };
    }
    catch (error) {
        captureSessionKind(current);
        if (turn !== epoch)
            return 'stale';
        loading = false;
        arrival.cancel();
        document.body.dataset.arrival = 'ready';
        received = false;
        document.body.dataset.dailyState = 'error';
        busy = false;
        refreshToolAvailability();
        receiveButton.hidden = true;
        el('receiver-controls').hidden = true;
        wave.setAttribute('hidden', '');
        if (error instanceof DailyClientError && error.code === 'PUZZLE_UNAVAILABLE') {
            title.textContent = 'The station is quiet today.';
            intro.hidden = true;
            el('unavailable').hidden = false;
            el('puzzle-meta').textContent = 'Daily transmission';
        }
        else if (needsAccountSignIn(error)) {
            el('daily-view').dataset.sessionRepair = 'true';
            title.textContent = 'Reconnect your profile.';
            intro.hidden = true;
            status.textContent = 'Sign in again to load your saved puzzle. Your progress stays safe.';
            retryButton.hidden = true;
            el('account-reconnect-button').hidden = false;
            message('');
        }
        else {
            title.textContent = error instanceof CodecError ? 'The transmission could not be recovered.' : 'The station could not be reached.';
            intro.hidden = true;
            status.textContent = error instanceof CodecError ? 'The audio did not pass its integrity checks. Please try again.' : 'Please try again.';
            retryButton.hidden = false;
            el('account-reconnect-button').hidden = !needsAccountSignIn(error);
            retryAction = async () => { await loadPuzzle(id); };
            message(error instanceof DailyClientError ? error.message : '', 'error');
        }
        revealStation();
        if (galleryBounds) stageLayout.settleFrom(galleryBounds);
    }
    return turn === epoch ? 'accepted' : 'stale';
}
async function returnForHint(kind: 'clue' | 'letter'): Promise<HintRevealToken | null> {
    const current = client, turn = epoch;
    const prepare = () => {
        if (!received) return;
        const token = hintReveal.begin(kind);
        pendingHint = { kind, token };
        updateClueDisclosure();
    };
    if (await navigate(currentRouteId, 'push', prepare) !== 'accepted' || current !== client || turn !== epoch || !received || activeView !== 'daily') return null;
    // Direct links to Hints may receive the puzzle only after entering the daily view.
    if (pendingHint?.kind !== kind) prepare();
    return pendingHint?.token ?? null;
}
async function action(name: 'hint'): Promise<void> {
    if (!client || busy) return;
    const current = client, turn = epoch;
    const token = await returnForHint('letter');
    if (!token) return;
    current.setElapsedSeconds(elapsed());
    retryButton.hidden = true;
    message('');
    try {
        automaticReveal = true; skipResultOnSettle = false;
        await current.hint();
        if (turn !== epoch) return;
        hintRetry = null;
        undoStack = [];
        sync(current.snapshot());
        if (current.snapshot().progress?.status !== 'solved') await animateHint('letter', token);
        else cancelHintAnimations();
    }
    catch (error) {
        if (turn === epoch) {
            cancelHintAnimations(); hintRetry = null;
            report(error);
            if (error instanceof DailyClientError && (error.status === 0 || error.status >= 500)) {
                retryButton.hidden = false;
                hintRetry = 'hint'; retryAction = retryHintAction;
            }
        }
    }
    finally {
        if (turn === epoch && current.snapshot().progress?.status === 'solved' && resultPresentation === 'none') showSolved(current.snapshot());
    }
}
async function revealWrittenClue(): Promise<void> {
    if (!client || !puzzle || clueToggle.disabled) return;
    const current = client, turn = epoch;
    const token = await returnForHint('clue');
    if (!token) return;
    try {
        await current.revealClue();
        if (turn !== epoch || current !== client) return;
        hintRetry = null;
        retryButton.hidden = true;
        sync(current.snapshot());
        message('');
        await animateHint('clue', token);
    } catch (error) { if (turn === epoch && current === client) {
        cancelHintAnimations(); hintRetry = null;
        report(error);
        if (error instanceof DailyClientError && (error.status === 0 || error.status >= 500)) {
            retryButton.hidden = false;
            hintRetry = 'clue'; retryAction = retryHintAction;
        }
    } }
}
async function retryHintAction(): Promise<void> {
    const requested = hintRetry, current = client;
    if (!requested || !current) return;
    if (requested === 'clue') await revealWrittenClue();
    else if (!current.snapshot().progress?.hintUsed) await action('hint');
    else { hintRetry = null; retryButton.hidden = true; message(''); }
}
async function navigate(id?: string, historyMode: HistoryMode = 'push', onDailyCommit?: () => void): Promise<LoadOutcome> {
    if ((activeView === 'account' && !account.canLeave) || (activeView === 'profile' && !playerProfile.canLeave)) {
        pageNotice(activeView === 'account' && completingAccountProfile
            ? 'Confirm your public name or sign out to continue.'
            : 'Please let your changes finish saving before leaving this page.'); return 'blocked';
    }
    const intent = ++viewIntentId; viewIntent = 'daily'; updateToolSelection();
    try {
    resultHandoff.cancel(); freshResultKey = '';
    suppressWelcome(); closeToolDialogs();
    skipResultOnSettle = true; settleResultBeforeLeaving();
    const samePuzzle = puzzle?.id === (id ?? serverTodayId);
    if (samePuzzle && puzzle && !loading && (id !== undefined || !newSignalAvailable)) {
        const request = beginRoute(); pageTransition.cancel();
        // The same completed run may have changed on another device. Restore its
        // actions and comparison from a fresh response before switching panels.
        if (activeView !== 'daily' && (resultPresentation === 'complete' || inlineResultKey) && !deferredReception && client) {
            const progress = client.snapshot().progress;
            if (progress?.status === 'solved' || isAttemptFailed(progress ?? null)) {
                const context = { puzzleId: puzzle.id, number: puzzle.number };
                const ready = await prepareDestination(request, 'Opening your result…', () => results.cancel(), current => results.open(context, current));
                if (!ready || request !== routeRequest) return 'stale';
                const surface = el('results-view');
                surface.dataset.returningResult = 'true'; surface.hidden = false;
                inlineResultKey = `${epoch}:${puzzle.id}:${progress?.status}:${isAttemptFailed(progress ?? null)}`;
                el('daily-view').classList.add('has-inline-result');
            }
        }
        const outcome = await transitionView('daily', request, () => {
            currentRouteId = id;
            applyRouteTheme(id, puzzle?.id);
            if (historyMode !== 'none' && location.pathname + location.search + location.hash !== puzzleUrl(id))
                history.pushState(null, '', puzzleUrl(id));
            syncPublicPuzzleMetadata();
            pageNotice('');
            onDailyCommit?.();
        });
        if (outcome !== 'accepted') return outcome;
        if (deferredReception && client) {
            const current = client, turn = epoch, saved = current.snapshot().progress!;
            try {
                await current.enableAutomatic();
                if (turn !== epoch || activeView !== 'daily') return 'stale';
                deferredReception = false;
                restoring = saved.revision > 0 || saved.status === 'solved';
                await receive({ opening: !restoring });
            } catch (error) {
                deferredReception = true; report(error);
                retryAction = async () => { await navigate(id, 'none'); };
                retryButton.hidden = false;
                return 'blocked';
            }
            finally { if (turn === epoch) restoring = false; }
        }
        return 'accepted';
    }
    return await loadPuzzle(id, historyMode);
    } finally { if (intent === viewIntentId) { viewIntent = null; updateToolSelection(); } }
}
const tutorial = new TutorialController({
    root: el('how-to-play'), stage: el('tutorial-stage'),
    wave: document.getElementById('tutorial-wave') as unknown as SVGSVGElement,
    trace: document.getElementById('tutorial-trace') as unknown as SVGPathElement,
    glyphLayer: el('tutorial-glyph-layer'), grid: el('tutorial-grid'),
    stepLabel: el('tutorial-step'), title: el('tutorial-title'), instruction: el('tutorial-copy'), feedback: el('tutorial-feedback'),
    sound: el<HTMLInputElement>('tutorial-sound'), skipButton: el<HTMLButtonElement>('tutorial-skip'),
    nextButton: el<HTMLButtonElement>('tutorial-next'), assistButton: el<HTMLButtonElement>('tutorial-assist'),
    retryButton: el<HTMLButtonElement>('tutorial-retry'), startButton: el<HTMLButtonElement>('tutorial-start'),
    restartButton: el<HTMLButtonElement>('tutorial-restart'), finishButton: el<HTMLButtonElement>('tutorial-finish'),
}, { getReducedMotion: motionIsReduced, getSoundEnabled: () => soundPreference.enabled });
el<HTMLInputElement>('tutorial-sound').addEventListener('change', event => {
    if (syncingSound) return;
    sound.checked = (event.target as HTMLInputElement).checked; soundPreference.setEnabled(sound.checked);
    if (!sound.checked) motion?.setSoundEnabled(false);
    refreshToolAvailability();
});
function tryPreferredSound(event: Event): void {
    const target = event.target;
    if (target instanceof Element && (target.closest('#sound, #tutorial-sound') || target.closest('label')?.querySelector('#sound, #tutorial-sound'))) return;
    if (!soundPreference.enabled || document.hidden) return;
    if (activeView === 'daily' && stage.dataset.phase === 'receiving' && !restoring && (audioBlocked || !audioGestureTried)) {
        audioGestureTried = true; audioBlocked = false;
        motion?.setSoundEnabled(false); motion?.setSoundEnabled(true);
    } else if (activeView === 'how-to-play' && el('tutorial-stage').dataset.phase === 'receiving') {
        const welcomeSound = el<HTMLInputElement>('tutorial-sound');
        if (welcomeSound.checked && audioGestureTried) return;
        audioGestureTried = true; syncingSound = true;
        welcomeSound.checked = false; welcomeSound.dispatchEvent(new Event('change'));
        welcomeSound.checked = true; welcomeSound.dispatchEvent(new Event('change')); syncingSound = false;
    }
}
document.addEventListener('pointerdown', tryPreferredSound, { capture: true });
document.addEventListener('keydown', tryPreferredSound, { capture: true });
el('tutorial-finish').addEventListener('click', () => { void navigate(); });
receiveButton.addEventListener('click', () => { void receive({ focus: true }); });
openingReplay.addEventListener('click', async () => {
    if (!received || busy || navigatingToReplay) return;
    // The daily panel enters before reception starts. Keep its play lease paused through that transition.
    navigatingToReplay = true;
    const turn = epoch;
    try {
        const navigation = navigate(currentRouteId), intent = viewIntentId;
        if (await navigation === 'accepted' && intent === viewIntentId && turn === epoch && activeView === 'daily')
            void receive({ replay: true });
    } finally {
        navigatingToReplay = false;
        reconcileClock();
    }
});
skipButton.addEventListener('click', () => { skipResultOnSettle = true; if (resultPresentation === 'animating') resolution.skip(); else { arrival.skip(); motion?.skip(); } });
replayButton.addEventListener('click', () => { if (!sound.checked || !received || busy) {
    toasts.show('Turn on Sound to replay the transmission.');
    return;
} const turn = epoch, controller = motion;
toasts.show('Replaying the transmission.');
void controller?.replay({ volume: .13 }).then(ok => { if (turn === epoch && controller === motion && !ok) {
    message('Audio could not play. Your puzzle and guesses are unchanged.');
} }); });
hintsButton.addEventListener('click', openHints);
clueToggle.addEventListener('click', () => { void revealWrittenClue(); });
hintButton.addEventListener('click', () => {
    if (!hintButton.disabled) void action('hint');
});
settingsButton.addEventListener('click', () => { if (!settingsButton.disabled) {
    el('settings-status').textContent = settingsSoundCopy();
    void toggleSection('settings');
} });
el('community-total').addEventListener('click', event => {
    if (event.defaultPrevented || activeView !== 'leaderboard' || motionIsReduced()) return;
    event.preventDefault();
    const table = el<HTMLDetailsElement>('community-table-wrap');
    changeStandingsDisclosure(el('community-board'), () => { table.open = !table.open; });
});
el('results-review-message').addEventListener('click', () => {
    const review = el('results-review-message'), expanded = review.getAttribute('aria-expanded') !== 'true';
    changeStandingsDisclosure(el('results-content'), () => { review.setAttribute('aria-expanded', String(expanded)); });
    if (expanded) {
        const phrase = el('solved-panel'), bounds = phrase.getBoundingClientRect();
        phrase.focus({ preventScroll: bounds.top >= 0 && bounds.bottom <= window.innerHeight });
    } else review.focus({ preventScroll: true });
});
el('leaderboard-button').addEventListener('click', () => {
    if (busy || loading) return;
    void toggleSection('leaderboard');
});
el('profile-button').addEventListener('click', () => { if (signedIn && !el<HTMLButtonElement>('profile-button').disabled) void toggleSection('profile'); });
el('settings-signin').addEventListener('click', () => { void openAccount('login').catch(error => pageNotice(error instanceof Error ? error.message : 'Sign in could not be opened.')); });
el('settings-signup').addEventListener('click', () => { void openAccount('signup').catch(error => pageNotice(error instanceof Error ? error.message : 'Sign up could not be opened.')); });
el('account-reconnect-button').addEventListener('click', () => { void openAccount('login').catch(error => { report(error); pageNotice(error instanceof Error ? error.message : 'Your profile could not be connected.'); }); });
el('stage-back').addEventListener('click', event => {
    if (!ordinaryClick(event as MouseEvent)) return;
    event.preventDefault();
    if (activeView === 'daily') void navigate();
    else if (activeView === 'account') void account.closeFromHeader();
    else void returnFromPage();
});
animationPreference.addEventListener('change', () => { motionPreference.set(animationPreference.value === 'reduced' ? 'reduced' : 'system'); updateMotionPreference(); });
el('archive-button').addEventListener('click', event => { if (ordinaryClick(event as MouseEvent)) { event.preventDefault(); void toggleSection('past-games'); } });
el('unavailable-archive').addEventListener('click', () => { void showSection('past-games', true, currentRouteId); });
el('today-button').addEventListener('click', event => { if (ordinaryClick(event as MouseEvent)) { event.preventDefault(); void navigate(); } });
el('past-games-back-today').addEventListener('click', () => { void navigate(); });
el('station-help-button').addEventListener('click', event => { if (ordinaryClick(event as MouseEvent) && !el('station-help-button').inert) { event.preventDefault(); void toggleSection('how-to-play'); } });
pastRetry.addEventListener('click', () => { void refreshPastGames(); });
pastProgressRetry.addEventListener('click', () => { void archiveProgress.load(); });
document.querySelectorAll<HTMLButtonElement>('[data-close]').forEach(button => button.addEventListener('click', () => { void returnFromPage(); }));
document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || document.querySelector('dialog[open]') || activeView === 'daily') return;
    event.preventDefault();
    if (activeView === 'account') void account.closeFromHeader();
    else void returnFromPage();
});
el('welcome-learn').addEventListener('click', () => { void showSection('how-to-play', true, currentRouteId); });
for (const id of ['welcome-dismiss', 'welcome-close']) el(id).addEventListener('click', () => { rememberWelcome(); welcomeDialog.close(); });
welcomeDialog.addEventListener('close', () => {
    rememberWelcome(); welcomePreviewAbort?.abort();
    const returnFocus = welcomeReturnFocus; welcomeReturnFocus = false;
    if (activeView === 'daily' && received && !loading) {
        if (returnFocus) el('daily-view').focus({ preventScroll: true });
        resumeClock();
    }
});
retryButton.addEventListener('click', () => { void retryAction().catch(report); });
restoreDraft.addEventListener('click', () => { const s = client?.snapshot(); if (!s?.recoverableDraft || s.progress?.status === 'solved' || isAttemptFailed(s.progress) || s.actionPending || busy || activityLeaseBlocked)
    return; try {
    client?.restoreDraft();
    automaticReveal = true; skipResultOnSettle = false;
    message('Your guesses were restored and are being checked.');
}
catch (error) {
    report(error);
} });
setInterval(() => { if (Date.now() >= nextReset) {
    newSignalAvailable = true;
    status.textContent = 'A new daily signal is available. You can finish this attempt or choose Today.';
    nextReset = Infinity;
    void refreshPastGames();
    if (activeView === 'past-games') { archiveProgress.cancel(true); void archiveProgress.load(); }
} }, 20000);
setInterval(() => {
    reconcileClock();
    if (playClock.running && client) {
        client.setElapsedSeconds(playClock.seconds);
        sendActivity('heartbeat');
    }
}, 5000);
setInterval(() => {
    if (activeView === 'daily' && received && !document.hidden && client?.hasActiveAttempt) updateTimer(elapsed());
}, 1000);
window.addEventListener('blur', () => { stopClock(); void client?.flush({ keepalive: true }).catch(() => {}); });
window.addEventListener('focus', () => {
    resumeClock();
    if (activeView === 'past-games' && !document.hidden) void archiveProgress.load();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) {
    stageLayout.finish();
    pageTransition.finish();
    cancelHintAnimations(); cancelInlineAnimations();
    resultHandoff.cancel(); freshResultKey = '';
    audioGestureTried = false;
    skipResultOnSettle = true; resolution.skip();
    motion?.setSoundEnabled(false);
    stopArchiveWaves();
    archiveProgress.cancel(true);
    arrival.skip();
    if (busy)
        motion?.skip();
    stopClock();
    void client?.flush({ keepalive: true }).catch(() => { });
}
else {
    if (activeView === 'past-games') { loadArchiveWaves(); void archiveProgress.load(); }
    if (welcomeVisit?.visibilityChanged(true)) showWelcome();
    if (activeView === 'daily' && resultPresentation === 'complete' && el('results-view').hidden) revealInlineResults(false);
    resumeClock();
} });
reducedMotion.addEventListener('change', updateMotionPreference);
let layoutWidth = document.documentElement.clientWidth;
window.addEventListener('resize', () => {
    stageLayout.finish();
    const width = document.documentElement.clientWidth;
    // A phone keyboard or collapsing address bar changes the visible height
    // during play. Keep navigation and clue motion alive across that change.
    if (isTouchHeightResize(window, layoutWidth, width)) return;
    layoutWidth = width;
    pageTransition.finish(); cancelHintAnimations();
    cancelInlineAnimations();
    if (busy) skipResultOnSettle = true;
    resolution.skip();
    if (document.body.dataset.arrival === 'opening' || document.body.dataset.arrival === 'docking') arrival.skip();
});
window.addEventListener('pagehide', () => { clearNavigationWait(); accountBootstrapRequest++; stageLayout.finish(); pageTransition.cancel(); stopClock(); void client?.flush({ keepalive: true }).catch(() => { }); arrival.cancel(); motion?.cancel(); tutorial.cancel(); stopArchiveWaves(); archiveProgress.cancel(true); archiveRequest++; archiveAbort?.abort(); archiveAbort = null;
    cancelPendingDestination?.(); cancelPendingDestination = undefined;
    cancelHintAnimations();
    clearResultPresentation(); community.cancel(); account.cancel(); playerProfile.cancel(); results.cancel(); motionSelect.close(); themeSelect?.close(); if (welcomeFrame !== null) cancelAnimationFrame(welcomeFrame); welcomeFrame = null; welcomePreviewAbort?.abort(); });
window.addEventListener('pageshow', event => {
    if (!event.persisted)
        return;
    if (!pageStarted && !accountReturn.present) { void initializeAccount(); return; }
    void refreshPastGames();
    if (activeView === 'past-games') void archiveProgress.load();
    if (activeView === 'leaderboard') void community.refresh();
    if (activeView === 'profile') void playerProfile.open();
    if (activeView === 'account') void account.open();
    if (welcomeDialog.open) void loadWelcomePreview();
    if (received && client?.snapshot().progress?.status === 'solved') showSolved(client.snapshot(), false, true);
    // A BFCache return must not retain an inert, cancelled reception.
    if (activeView === 'how-to-play') void tutorial.start();
    if (activeView === 'daily' && !received && recording && puzzle && client && !loading && !deferredReception) {
        const turn = epoch;
        busy = false;
        restoring = true;
        void receive({ opening: false, replay: inputs.length > 0 }).finally(() => { if (turn === epoch) restoring = false; });
    }
    else resumeClock();
    // A pagehide can cancel the frame between settlement and the invitation.
    if (activeView === 'daily' && received && !welcomeDialog.open) offerWelcomeAfterOpening();
});
window.addEventListener('popstate', () => {
    const requested = puzzleIdFromLocation(), next = viewFromLocation();
    const previous = viewUrl(activeView, currentRouteId);
    const transition = next === 'daily' ? navigate(requested, 'none') : showSection(next, false, requested);
    void transition.then(outcome => { if (outcome === 'blocked') history.replaceState(null, '', previous); });
});
const initialView = viewFromLocation();
let pageStarted = false;
let accountBootstrapRequest = 0;
function startPage(): void {
    if (pageStarted) return;
    pageStarted = true;
    if (initialView === 'daily') { if (location.hash === '#results') history.replaceState(null, '', puzzleUrl(currentRouteId)); void loadPuzzle(currentRouteId); }
    else if (initialView === 'how-to-play') commitView(initialView, false);
    else void showSection(initialView, false, currentRouteId);
}
async function initializeAccount(): Promise<void> {
    const request = ++accountBootstrapRequest;
    const state = await account.bootstrap();
    if (request !== accountBootstrapRequest || state === 'cancelled') return;
    if (state === 'recovery' || state === 'password-signin') { commitView('account', false); void account.open(); }
    else if (state === 'signin' && initialView !== 'past-games' && initialView !== 'how-to-play') {
        // A retained member session needs explicit repair before protected game
        // reads. Keep its puzzle URL so a successful reconnect returns there;
        // never replace the member's installation with a fresh guest attempt.
        resumePuzzleAfterSignIn = initialView === 'daily';
        commitView('account', false); void account.open();
    }
    else if (state === 'name') {
        // An authenticated, unfinished profile is part of account setup. Give
        // refresh/history and optional reporting the same private account route.
        history.replaceState(null, '', viewUrl('account', currentRouteId));
        completingAccountProfile = true;
        commitView('account', false); void account.open();
    }
    else startPage();
}
if (accountReturn.present) {
    commitView('account', false);
    void account.callback(accountReturn);
} else void initializeAccount();
