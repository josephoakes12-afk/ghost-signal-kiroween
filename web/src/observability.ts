import { inject, type BeforeSendEvent } from '@vercel/analytics';
import { injectSpeedInsights, type BeforeSendMiddleware } from '@vercel/speed-insights';

const productionOrigin = 'https://ghostsignal.builtby2.co.uk';
const publicViews = new Set(['', '#past-games', '#how-to-play', '#hints', '#settings', '#leaderboard']);

/** Only public page paths may enter aggregate traffic/performance reporting. */
export function publicTelemetryUrl(raw: string): string | null {
    try {
        const url = new URL(raw);
        if (url.origin !== productionOrigin || url.username || url.password || !publicViews.has(url.hash)) return null;
        if (url.pathname !== '/' && url.pathname !== '/index.html'
            && !/^\/transmission\/20\d{2}-\d{2}-\d{2}$/.test(url.pathname)) return null;
        // Includes one-use auth codes, arbitrary query values and utility hashes.
        url.search = ''; url.hash = '';
        if (url.pathname === '/index.html') url.pathname = '/';
        return url.href;
    } catch { return null; }
}

export function analyticsPage(event: BeforeSendEvent): BeforeSendEvent | null {
    const url = publicTelemetryUrl(event.url);
    return event.type === 'pageview' && url ? { type: 'pageview', url } : null;
}

export const speedPage: BeforeSendMiddleware = event => {
    const url = publicTelemetryUrl(event.url);
    return url ? { type: 'vital', url, route: new URL(url).pathname === '/' ? '/' : '/transmission/[date]' } : null;
};

export function privacySignal(navigator: { doNotTrack?: string | null; globalPrivacyControl?: boolean }): boolean {
    return navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true;
}

/** Optional aggregate reporting must never delay play or initialise on previews. */
export function startObservability(): void {
    if (typeof window === 'undefined') return;
    const maySend = () => !privacySignal(window.navigator) && publicTelemetryUrl(window.location.href) !== null;
    try {
        if (!maySend()) return;
        inject({ mode: 'production', debug: false, beforeSend: event => maySend() ? analyticsPage(event) : null });
        injectSpeedInsights({ debug: false, softNavs: false,
            beforeSend: event => maySend() ? speedPage(event) : null });
    } catch { /* Analytics unavailable or blocked: gameplay proceeds normally. */ }
}
