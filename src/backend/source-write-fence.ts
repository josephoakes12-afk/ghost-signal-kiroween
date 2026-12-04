// Additive, explicit Neon cutover fence. No request path installs or changes it.
import { randomUUID } from 'node:crypto';
import { neon } from '@neondatabase/serverless';

export const FENCED_TABLES = [
  'ghost_signal_schema','ghost_signal_community_schema','ghost_signal_sessions','ghost_signal_progress',
  'ghost_signal_rate_limits','ghost_signal_players','ghost_signal_player_sessions',
  'ghost_signal_player_progress','ghost_signal_player_name_limits',
] as const;
export const FENCE_FUNCTION_BODY = `BEGIN
  PERFORM pg_advisory_xact_lock_shared(1684238707,2);
  IF (SELECT frozen FROM public.ghost_signal_transfer_fence WHERE id=1 FOR SHARE) IS DISTINCT FROM false THEN
    RAISE EXCEPTION USING ERRCODE='GS001', MESSAGE='The source game database is temporarily read only.';
  END IF;
  RETURN NULL;
END`;
export const FENCE_PROOF_SQL = `SELECT c.relname,t.tgenabled,t.tgtype,p.proname,nf.nspname AS function_schema,
  p.prosrc,p.prosecdef FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
  JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
  JOIN pg_namespace nf ON nf.oid=p.pronamespace
  WHERE n.nspname='public' AND c.relname=ANY($1::text[]) AND t.tgname='gs_transfer_fence' AND NOT t.tgisinternal`;

export function validateFenceProof(rows:Record<string,unknown>[]):void{
  if(rows.length!==FENCED_TABLES.length||new Set(rows.map(row=>row.relname)).size!==FENCED_TABLES.length
    ||rows.some(row=>!FENCED_TABLES.includes(row.relname as typeof FENCED_TABLES[number])||row.tgenabled!=='A'
      ||Number(row.tgtype)!==62||row.proname!=='ghost_signal_enforce_transfer_fence'||row.function_schema!=='public'
      ||row.prosrc!==FENCE_FUNCTION_BODY||row.prosecdef!==false))throw new Error('Source write fence triggers are missing, disabled or incompatible.');
}

export async function installSourceWriteFence(connectionString:string):Promise<void>{
  const sql=neon(connectionString);
  await sql.transaction([
    sql.query('SELECT pg_advisory_xact_lock(1684238707,2)'),
    sql.query(`CREATE TABLE IF NOT EXISTS public.ghost_signal_transfer_fence (
      id INTEGER PRIMARY KEY CHECK(id=1),frozen BOOLEAN NOT NULL,frozen_at TIMESTAMPTZ,generation TEXT NOT NULL,
      CHECK((frozen AND frozen_at IS NOT NULL) OR (NOT frozen AND frozen_at IS NULL)))`),
    sql.query('INSERT INTO public.ghost_signal_transfer_fence VALUES(1,false,NULL,$1) ON CONFLICT(id) DO NOTHING',[randomUUID()]),
    sql.query(`CREATE OR REPLACE FUNCTION public.ghost_signal_enforce_transfer_fence() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fence$${FENCE_FUNCTION_BODY}$fence$`),
    ...FENCED_TABLES.flatMap(table=>[
      sql.query(`DROP TRIGGER IF EXISTS gs_transfer_fence ON public.${table}`),
      sql.query(`CREATE TRIGGER gs_transfer_fence BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION public.ghost_signal_enforce_transfer_fence()`),
      sql.query(`ALTER TABLE public.${table} ENABLE ALWAYS TRIGGER gs_transfer_fence`),
    ]),
  ],{fetchOptions:{signal:AbortSignal.timeout(30000)}});
}
export async function verifySourceWriteFence(connectionString:string):Promise<void>{
  const sql=neon(connectionString);
  const rows=await sql.query(FENCE_PROOF_SQL,[[...FENCED_TABLES]],{fetchOptions:{signal:AbortSignal.timeout(10000)}});
  validateFenceProof(rows);
}
export async function sourceFenceFrozen(connectionString:string):Promise<boolean>{
  const rows=await neon(connectionString).query('SELECT frozen FROM public.ghost_signal_transfer_fence WHERE id=1',[],{fetchOptions:{signal:AbortSignal.timeout(10000)}});
  if(rows.length!==1||typeof rows[0].frozen!=='boolean')throw new Error('Source write fence marker is unavailable.');
  return rows[0].frozen;
}
export async function setSourceFrozen(connectionString:string,frozen:boolean):Promise<void>{
  await verifySourceWriteFence(connectionString);
  const sql=neon(connectionString);
  await sql.transaction([
    // Exclusive lock waits for every earlier statement-trigger shared lock.
    sql.query('SELECT pg_advisory_xact_lock(1684238707,2)'),
    sql.query(`UPDATE public.ghost_signal_transfer_fence SET frozen=$1,
      frozen_at=CASE WHEN $1 THEN clock_timestamp() ELSE NULL END,generation=$2
      WHERE id=1 AND frozen IS DISTINCT FROM $1`,[frozen,randomUUID()]),
  ],{fetchOptions:{signal:AbortSignal.timeout(30000)}});
  if(await sourceFenceFrozen(connectionString)!==frozen)throw new Error('Source write fence state was not confirmed.');
}
