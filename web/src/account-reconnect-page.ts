import { completeProviderReconnectPage, RECONNECT_PATH } from './account-provider-reconnect.js';

const status = document.getElementById('reconnect-status');
if (status) void completeProviderReconnectPage({ href: location.href,
  scrub: () => history.replaceState(null, '', RECONNECT_PATH),
  show: message => { status.textContent = message; },
});
document.getElementById('reconnect-close')?.addEventListener('click', () => window.close());
