// Separate optional private group. No runtime DDL, hooks or Auth-table grants.
export const PROVIDER_SESSION_TABLES = ['provider_auth_intents', 'provider_session_attestations', 'provider_security_fences'] as const;
export const PROVIDER_SESSION_ROUTINES = ['provider_session_facts(uuid,uuid)', 'provider_pkce_preflight(text,text)', 'provider_account_authority(uuid,uuid,text)'] as const;
export const PROVIDER_INTENT_PHASES=['created','bound','may_have_sent','completed','uncertain','cancelled'] as const;
export const PROVIDER_INTENT_OWNER_CHECK=`(phase IN ('created','cancelled') AND user_id IS NULL AND session_id IS NULL AND subject_hash IS NULL AND scope IS NULL AND epoch IS NULL)
    OR (phase<>'created' AND user_id IS NOT NULL AND subject_hash IS NOT NULL AND scope IS NOT NULL AND epoch IS NOT NULL AND (kind='bff_pkce' OR session_id IS NOT NULL))`;
const routineGrants=(names:readonly string[])=>names.map(name=>`ALTER FUNCTION ghost_signal.${name} OWNER TO postgres;
REVOKE ALL ON FUNCTION ghost_signal.${name} FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
GRANT EXECUTE ON FUNCTION ghost_signal.${name} TO ghost_signal_owner;`).join('\n');
const PKCE_PREFLIGHT=`CREATE FUNCTION ghost_signal.provider_pkce_preflight(target_code text,target_challenge text)
RETURNS TABLE(flow_id uuid,user_id uuid,provider text,subject text,identity_id uuid)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET timezone='UTC' AS $function$
 WITH exact AS (
   SELECT f.id,f.user_id,f.provider_type FROM auth.flow_state f JOIN auth.users u ON u.id=f.user_id
   WHERE length(target_code)<=128 AND target_challenge ~ '^[A-Za-z0-9_-]{43}$'
     AND f.auth_code=target_code AND f.code_challenge=target_challenge AND f.code_challenge_method='s256'
     AND f.authentication_method='oauth' AND f.provider_type IN ('apple','google') AND f.user_id IS NOT NULL
     AND u.email_confirmed_at IS NOT NULL AND NOT COALESCE(u.is_anonymous,false)
     AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<=pg_catalog.clock_timestamp())
     AND f.created_at<=pg_catalog.clock_timestamp() AND f.created_at+interval '5 minutes'>pg_catalog.clock_timestamp()
     AND (session_user='ghost_signal_owner' OR pg_catalog.current_setting('role',true)='ghost_signal_owner')
     AND (auth.uid() IS NULL OR auth.uid()=f.user_id)
   LIMIT 2
 ), candidates AS (
   SELECT e.id,e.user_id,e.provider_type,i.provider_id,i.identity_data,i.id AS identity_id FROM exact e JOIN auth.identities i
     ON i.user_id=e.user_id AND i.provider=e.provider_type LIMIT 2
 )
 SELECT id,user_id,provider_type,provider_id,identity_id FROM candidates
 WHERE (SELECT count(*) FROM exact)=1 AND (SELECT count(*) FROM candidates)=1
   AND provider_id ~ '^[!-~]{1,255}$' AND (NOT (identity_data ? 'sub') OR identity_data->>'sub'=provider_id)
$function$;`;
/** User row, never identity row, is the serialization barrier. Pinned GoTrue
 * unlink deletes identity THEN updates this user in the SAME transaction. */
const ACCOUNT_AUTHORITY=`CREATE FUNCTION ghost_signal.provider_account_authority(target_user uuid,target_session uuid,target_provider text)
RETURNS TABLE(user_id uuid,session_id uuid,account_active boolean,confirmed boolean,live boolean,methods text[],identity_id uuid,subject text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET timezone='UTC' AS $function$
BEGIN
 IF target_user IS NULL OR (target_provider IS NOT NULL AND target_provider NOT IN ('apple','google'))
   OR NOT(session_user='ghost_signal_owner' OR pg_catalog.current_setting('role',true)='ghost_signal_owner')
   OR (auth.uid() IS NOT NULL AND auth.uid()<>target_user) THEN RETURN; END IF;
 PERFORM 1 FROM auth.users u WHERE u.id=target_user FOR UPDATE;
 IF NOT FOUND THEN RETURN; END IF;
 RETURN QUERY
 WITH candidates AS (
   SELECT i.id,i.provider_id,i.identity_data FROM auth.identities i
   WHERE i.user_id=target_user AND i.provider=target_provider LIMIT 2
 ), coherent AS (
   SELECT c.id,c.provider_id FROM candidates c WHERE (SELECT count(*) FROM candidates)=1
     AND c.provider_id ~ '^[!-~]{1,255}$' AND (NOT(c.identity_data ? 'sub') OR c.identity_data->>'sub'=c.provider_id)
 )
 SELECT u.id,target_session,
   (u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<=pg_catalog.clock_timestamp()) AND NOT COALESCE(u.is_anonymous,false)),
   (u.email_confirmed_at IS NOT NULL AND NOT COALESCE(u.is_anonymous,false)),
   (s.id IS NOT NULL AND (s.not_after IS NULL OR s.not_after>pg_catalog.clock_timestamp())
     AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<=pg_catalog.clock_timestamp()) AND NOT COALESCE(u.is_anonymous,false)),
   COALESCE((SELECT array_agg(DISTINCT a.method ORDER BY a.method)
     FROM (SELECT am.authentication_method::text AS method FROM auth.mfa_amr_claims am WHERE am.session_id=s.id LIMIT 33) a),ARRAY[]::text[]),
   c.id,c.provider_id
 FROM auth.users u LEFT JOIN auth.sessions s ON s.id=target_session AND s.user_id=target_user
 LEFT JOIN coherent c ON true WHERE u.id=target_user;
END
$function$;`;
export const PROVIDER_SESSION_SCHEMA = `
CREATE TABLE ghost_signal.provider_auth_intents (
  intent_hash text PRIMARY KEY CHECK(intent_hash ~ '^[0-9a-f]{64}$'),
  context_hash text NOT NULL CHECK(context_hash ~ '^[0-9a-f]{64}$'),
  provider text NOT NULL CHECK(provider IN ('apple','google')),audience text NOT NULL CHECK(length(audience) BETWEEN 1 AND 255),
  configuration_hash text NOT NULL CHECK(configuration_hash ~ '^[0-9a-f]{64}$'),
  challenge_hash text NOT NULL CHECK(challenge_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK(kind IN ('native_nonce','bff_pkce')),
  phase text NOT NULL CHECK(phase IN ('created','bound','may_have_sent','completed','uncertain','cancelled')),
  user_id uuid,session_id uuid,subject_hash text CHECK(subject_hash ~ '^[0-9a-f]{64}$'),
  scope text CHECK(length(scope) BETWEEN 1 AND 255),epoch uuid,evidence_hash text CHECK(evidence_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,commit_expires_at timestamptz NOT NULL CHECK(commit_expires_at=created_at+interval '5 minutes'),
  expires_at timestamptz NOT NULL CHECK(expires_at=created_at+interval '24 hours'),completed_at timestamptz,
  identity_binding_hash text CHECK(identity_binding_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT provider_auth_intents_check2 CHECK(${PROVIDER_INTENT_OWNER_CHECK}),
  CHECK((phase='completed' AND completed_at IS NOT NULL AND evidence_hash IS NOT NULL AND session_id IS NOT NULL)
    OR (phase<>'completed' AND completed_at IS NULL AND evidence_hash IS NULL)),
  CONSTRAINT provider_auth_intents_user_fkey FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE INDEX provider_auth_intents_context ON ghost_signal.provider_auth_intents(context_hash,created_at);
CREATE INDEX provider_auth_intents_expiry ON ghost_signal.provider_auth_intents(expires_at,intent_hash);
CREATE INDEX provider_auth_intents_user ON ghost_signal.provider_auth_intents(user_id) WHERE user_id IS NOT NULL;
CREATE TABLE ghost_signal.provider_security_fences (
  provider text NOT NULL CHECK(provider IN ('apple','google')),scope text NOT NULL CHECK(length(scope) BETWEEN 1 AND 255),
  subject_hash text NOT NULL CHECK(subject_hash ~ '^[0-9a-f]{64}$'),epoch uuid NOT NULL,
  event_at timestamptz,event_kind text CHECK(event_kind IN ('consent-revoked','account-deleted')),
  event_hash text CHECK(event_hash ~ '^[0-9a-f]{64}$'),barrier_at timestamptz,conflicted boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,PRIMARY KEY(provider,scope,subject_hash),
  CHECK((event_at IS NULL AND event_kind IS NULL AND event_hash IS NULL AND barrier_at IS NULL AND NOT conflicted)
    OR (event_at IS NOT NULL AND event_kind IS NOT NULL AND event_hash IS NOT NULL AND barrier_at IS NOT NULL))
);
CREATE TABLE ghost_signal.provider_session_attestations (
  user_id uuid NOT NULL,session_id uuid NOT NULL,provider text NOT NULL CHECK(provider IN ('apple','google')),
  audience text NOT NULL CHECK(length(audience) BETWEEN 1 AND 255),configuration_hash text NOT NULL CHECK(configuration_hash ~ '^[0-9a-f]{64}$'),
  subject_hash text NOT NULL CHECK(subject_hash ~ '^[0-9a-f]{64}$'),scope text NOT NULL CHECK(length(scope) BETWEEN 1 AND 255),epoch uuid NOT NULL,
  intent_hash text NOT NULL UNIQUE CHECK(intent_hash ~ '^[0-9a-f]{64}$'),evidence_hash text NOT NULL CHECK(evidence_hash ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz NOT NULL,expires_at timestamptz NOT NULL CHECK(expires_at>verified_at AND expires_at<=verified_at+interval '30 days'),
  identity_binding_hash text CHECK(identity_binding_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY(user_id,session_id),
  CONSTRAINT provider_session_attestations_user_fkey FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE
);
CREATE INDEX provider_session_attestations_expiry ON ghost_signal.provider_session_attestations(expires_at,session_id);
${PROVIDER_SESSION_TABLES.map(name => `ALTER TABLE ghost_signal.${name} OWNER TO postgres;
ALTER TABLE ghost_signal.${name} ENABLE ROW LEVEL SECURITY;ALTER TABLE ghost_signal.${name} FORCE ROW LEVEL SECURITY;
REVOKE ALL ON ghost_signal.${name} FROM PUBLIC,anon,authenticated,service_role,ghost_signal_owner;
GRANT SELECT,INSERT,UPDATE,DELETE ON ghost_signal.${name} TO ghost_signal_owner;
CREATE POLICY ${name}_runtime ON ghost_signal.${name} TO ghost_signal_owner USING(true) WITH CHECK(true);`).join('\n')}

CREATE FUNCTION ghost_signal.provider_session_facts(target_user uuid,target_session uuid)
RETURNS TABLE(user_id uuid,session_id uuid,live boolean,confirmed boolean,methods text[])
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp SET timezone='UTC' AS $function$
 SELECT s.user_id,s.id,(s.not_after IS NULL OR s.not_after>pg_catalog.clock_timestamp())
   AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<=pg_catalog.clock_timestamp()),
   (u.email_confirmed_at IS NOT NULL AND NOT COALESCE(u.is_anonymous,false)),
   COALESCE((SELECT array_agg(DISTINCT a.method ORDER BY a.method)
     FROM (SELECT authentication_method::text AS method FROM auth.mfa_amr_claims WHERE session_id=s.id LIMIT 33) a),ARRAY[]::text[])
 FROM auth.sessions s JOIN auth.users u ON u.id=s.user_id
 WHERE s.id=target_session AND s.user_id=target_user
   AND (session_user='ghost_signal_owner' OR pg_catalog.current_setting('role',true)='ghost_signal_owner')
   AND (auth.uid() IS NULL OR auth.uid()=target_user)
$function$;
${PKCE_PREFLIGHT}
${ACCOUNT_AUTHORITY}
${routineGrants(PROVIDER_SESSION_ROUTINES)}
`;
// Explicit local-only upgrade. Nullable legacy bindings are NEVER authority.
// No CASCADE, Auth DDL, new table or broad grant. Runtime never executes this.
export const PROVIDER_SESSION_CONTINUITY_UPGRADE=`
ALTER TABLE ghost_signal.provider_auth_intents ADD COLUMN identity_binding_hash text CHECK(identity_binding_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE ghost_signal.provider_session_attestations ADD COLUMN identity_binding_hash text CHECK(identity_binding_hash ~ '^[0-9a-f]{64}$');
DROP FUNCTION ghost_signal.provider_pkce_preflight(text,text);
${PKCE_PREFLIGHT}
${ACCOUNT_AUTHORITY}
${routineGrants(['provider_pkce_preflight(text,text)','provider_account_authority(uuid,uuid,text)'])}
`;
/** Explicit optional migration only. Defaults validate every existing row;
 * unknown orphans or invalid states fail, never backfill/delete to fit. The
 * two FKs necessarily add their system RI triggers on both sides. */
export const PROVIDER_SESSION_LIFECYCLE_UPGRADE=`
CREATE INDEX provider_auth_intents_user ON ghost_signal.provider_auth_intents(user_id) WHERE user_id IS NOT NULL;
ALTER TABLE ghost_signal.provider_auth_intents ADD CONSTRAINT provider_auth_intents_user_fkey
  FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ghost_signal.provider_session_attestations ADD CONSTRAINT provider_session_attestations_user_fkey
  FOREIGN KEY(user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE ghost_signal.provider_auth_intents DROP CONSTRAINT provider_auth_intents_phase_check;
ALTER TABLE ghost_signal.provider_auth_intents ADD CONSTRAINT provider_auth_intents_phase_check
  CHECK(phase IN ('created','bound','may_have_sent','completed','uncertain','cancelled'));
ALTER TABLE ghost_signal.provider_auth_intents DROP CONSTRAINT provider_auth_intents_check2;
ALTER TABLE ghost_signal.provider_auth_intents ADD CONSTRAINT provider_auth_intents_check2
  CHECK(${PROVIDER_INTENT_OWNER_CHECK});
`;
