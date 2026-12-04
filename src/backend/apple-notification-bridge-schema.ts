// Optional index only. No runtime DDL or new table/column/Auth grant.
export const APPLE_NOTIFICATION_FENCE_INDEX = 'provider_security_fences_apple_event';
export const APPLE_NOTIFICATION_FENCE_INDEX_SCHEMA = `CREATE INDEX ${APPLE_NOTIFICATION_FENCE_INDEX}
ON ghost_signal.provider_security_fences(provider,scope,event_hash) WHERE event_hash IS NOT NULL;`;
