// Optional decorator only. No runtime installs it; omitted AccountControls
// options retain behavior. The side-effectful caller guard runs exactly ONCE.
import type { AccountControls, AccountTransactionGuard, AccountAuthority } from './account-controls.js';
import { AppleGrantStore } from './apple-grant-store.js';
import type { PostgresQuery } from './postgres-database.js';
import type { AppleGrantCipher } from './apple-grants.js';

const custodyDecorators = new WeakMap<AccountControls, AppleGrantStore>();
/** Pure server composition check. A clone/plain controls object or a legacy
 * store cannot claim response-custody deletion handling. No network or SQL. */
export function assertAppleResponseCustodyControls(controls: AccountControls, cipher: AppleGrantCipher, reservationSecret: string): void {
  const store = controls && custodyDecorators.get(controls);
  if (!(store instanceof AppleGrantStore)) throw new TypeError('Use the exact Apple response-custody account controls.');
  try { store.assertResponseCustodyConfiguration(cipher, reservationSecret); }
  catch { throw new TypeError('Use compatible Apple response-custody account controls.'); }
}

export function withAppleAccountDeletion(base: AccountControls, store: AppleGrantStore,
  prelock?: (tx: PostgresQuery, userId: string) => Promise<void>): AccountControls {
  const decorated: AccountControls = {
    assertSession: (userId, token, now) => base.assertSession(userId, token, now),
    exportData: (userId, now, identity, token, guard, options) => base.exportData(userId, now, identity, token, guard, options),
    deleteAccount: (userId: string, callerGuard?: AccountTransactionGuard,authority?:AccountAuthority,beforeWork?:AccountTransactionGuard) => base.deleteAccount(userId, async tx => {
      // Base already holds account/all-owned-player locks. For unclaimed native
      // deletion this separate PURE prelock captures guest player/install first.
      await prelock?.(tx, userId);
      await store.stageAccountDeletion(tx, 'supabase:' + userId.toLowerCase());
      // Apple waits/staging happen before the original final liveness/receipt
      // guard, not after it; any rejection rolls all staging/erasure back.
      if (callerGuard) await callerGuard(tx);
    },authority,beforeWork),
  };
  custodyDecorators.set(decorated, store);
  return Object.freeze(decorated);
}
