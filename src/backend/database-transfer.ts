// Explicit, full application-data transfer. Source is read-only and must be fenced.
import { createHash } from 'node:crypto';
import { neon } from '@neondatabase/serverless';
import { validStoredProgress } from './stored-progress.js';
import { validateStationName } from './community.js';
import type { PostgresDatabase, PostgresQuery } from './postgres-database.js';
import { FENCE_PROOF_SQL, FENCED_TABLES, validateFenceProof } from './source-write-fence.js';

const definition = (name:string, columns:string[], key:string[], numeric:string[]=[], timestamps:string[]=[]) => ({name,columns,key,numeric,timestamps});
export const TRANSFER_TABLES = [
  definition('ghost_signal_schema',['id','version'],['id'],['id','version']),
  definition('ghost_signal_community_schema',['id','version'],['id'],['id','version']),
  definition('ghost_signal_sessions',['id','expires_at'],['id'],[],['expires_at']),
  definition('ghost_signal_progress',['session_id','puzzle_id','revision','updated_at','progress_json'],['session_id','puzzle_id'],['revision'],['updated_at']),
  definition('ghost_signal_rate_limits',['key_hash','window_start','expires_at','count'],['key_hash','window_start'],['window_start','count'],['expires_at']),
  definition('ghost_signal_players',['id','account_id','display_name','name_key','created_at','name_updated_at','legacy_session_id','merged_into'],['id']),
  definition('ghost_signal_player_sessions',['session_id','player_id'],['session_id']),
  definition('ghost_signal_player_progress',['player_id','puzzle_id','revision','updated_at','first_started_at','progress_json','solved_at','failed_at','hint_used','mistakes','elapsed_seconds','ranking_eligible'],['player_id','puzzle_id'],['revision','hint_used','mistakes','elapsed_seconds','ranking_eligible']),
  definition('ghost_signal_player_name_limits',['player_id','day','attempts'],['player_id','day'],['attempts']),
] as const;
export type TransferTable = typeof TRANSFER_TABLES[number]['name'];
export interface TransferFence { frozen:true; frozenAt:string; generation:string }
export interface DatabaseSnapshot {
  format:'ghost-signal-database';version:1;exportedAt:string;fence:TransferFence;
  tables:Record<TransferTable,Record<string,unknown>[]>;digest:string;
}
const invalid=()=>new Error('Invalid or unsupported Ghost Signal database snapshot.');
function record(value:unknown):value is Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function exact(value:Record<string,unknown>,keys:readonly string[]):boolean{return Object.keys(value).sort().join('\0')===[...keys].sort().join('\0');}
function stamp(value:unknown):value is string{return typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;}
function integer(value:unknown,min=0):value is number{return typeof value==='number'&&Number.isSafeInteger(value)&&value>=min;}
function text(value:unknown):value is string{return typeof value==='string'&&value.length>0&&value.length<=500;}
const hashId=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const day=(value:unknown)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&stamp(value+'T00:00:00.000Z');
function canonical(value:unknown):string {
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(record(value))return '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  if(value===null||typeof value==='string'||typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value)))return JSON.stringify(value);
  throw invalid();
}
function normalized(tables:DatabaseSnapshot['tables']):DatabaseSnapshot['tables']{
  return Object.fromEntries(TRANSFER_TABLES.map(table=>[table.name,[...tables[table.name]].sort((left,right)=>{
    const a=canonical(table.key.map(key=>left[key])),b=canonical(table.key.map(key=>right[key]));return a<b?-1:a>b?1:0;
  })])) as DatabaseSnapshot['tables'];
}
export function snapshotDigest(tables:DatabaseSnapshot['tables'],fence:TransferFence):string {
  return createHash('sha256').update(canonical({tables:normalized(tables),fence})).digest('hex');
}
export function makeSnapshot(tables:DatabaseSnapshot['tables'],fence:TransferFence,now=new Date()):DatabaseSnapshot {
  const snapshot:DatabaseSnapshot={format:'ghost-signal-database',version:1,exportedAt:now.toISOString(),fence,
    tables:normalized(tables),digest:snapshotDigest(tables,fence)};
  return validateDatabaseSnapshot(snapshot);
}
export function validateDatabaseSnapshot(value:unknown):DatabaseSnapshot {
  if(!record(value)||!exact(value,['format','version','exportedAt','fence','tables','digest'])||value.format!=='ghost-signal-database'||value.version!==1
    ||!stamp(value.exportedAt)||!record(value.fence)||!exact(value.fence,['frozen','frozenAt','generation'])||value.fence.frozen!==true
    ||!stamp(value.fence.frozenAt)||!text(value.fence.generation)||!record(value.tables)
    ||!exact(value.tables,TRANSFER_TABLES.map(table=>table.name))||typeof value.digest!=='string'||!/^[a-f0-9]{64}$/.test(value.digest))throw invalid();
  const tables=value.tables as DatabaseSnapshot['tables'];
  for(const table of TRANSFER_TABLES){
    const rows=tables[table.name];if(!Array.isArray(rows)||rows.length>250000)throw invalid();const keys=new Set<string>();
    for(const row of rows){
      if(!record(row)||!exact(row,table.columns)||table.numeric.some(key=>!integer(row[key]))||table.timestamps.some(key=>!stamp(row[key])))throw invalid();
      const key=canonical(table.key.map(column=>row[column]));if(keys.has(key))throw invalid();keys.add(key);
      if(table.name==='ghost_signal_schema'||table.name==='ghost_signal_community_schema'){
        if(row.id!==1||row.version!==1)throw invalid();
      }else if(table.name==='ghost_signal_sessions'){if(!hashId(row.id))throw invalid();
      }else if(table.name==='ghost_signal_rate_limits'){if(!hashId(row.key_hash)||!integer(row.count,1))throw invalid();
      }else if(table.name==='ghost_signal_players'){
        if(!text(row.id)||!(row.account_id===null||text(row.account_id))||!stamp(row.created_at)
          ||!(row.name_updated_at===null||stamp(row.name_updated_at))||!(row.legacy_session_id===null||hashId(row.legacy_session_id))
          ||!(row.merged_into===null||text(row.merged_into))||(row.display_name===null)!==(row.name_key===null))throw invalid();
        if(row.display_name!==null){const name=validateStationName(row.display_name);if(name.displayName!==row.display_name||name.nameKey!==row.name_key)throw invalid();}
      }else if(table.name==='ghost_signal_player_sessions'){if(!hashId(row.session_id)||!text(row.player_id))throw invalid();
      }else if(table.name==='ghost_signal_player_name_limits'){if(!text(row.player_id)||!day(row.day)||!integer(row.attempts,1))throw invalid();
      }else{
        const canonicalProgress=table.name==='ghost_signal_player_progress';
        if(!day(row.puzzle_id)||!integer(row.revision,1))throw invalid();
        let p:unknown=row.progress_json;
        if(canonicalProgress){if(typeof p!=='string')throw invalid();try{p=JSON.parse(p);}catch{throw invalid();}}
        if(!validStoredProgress(p,String(row.puzzle_id))||p.revision!==row.revision||p.updatedAt!==row.updated_at)throw invalid();
        if(canonicalProgress){
          if(!text(row.player_id)||!stamp(row.first_started_at)||row.solved_at!==p.solvedAt||row.failed_at!==(p.automatic?.failedAt??null)
            ||row.hint_used!==(p.hintUsed?1:0)||row.mistakes!==(p.automatic?.mistakes??0)||row.elapsed_seconds!==p.elapsedSeconds
            ||(p.competition!==undefined
              ? row.ranking_eligible!==(p.timing?.eligible===true&&p.competition.eligible?1:0)
              : ![0,p.timing?.eligible===true?1:0].includes(Number(row.ranking_eligible))))throw invalid();
        }else if(!hashId(row.session_id))throw invalid();
      }
    }
    if((table.name==='ghost_signal_schema'||table.name==='ghost_signal_community_schema')&&rows.length!==1)throw invalid();
  }
  const players=new Set(tables.ghost_signal_players.map(row=>row.id)),sessions=new Set(tables.ghost_signal_sessions.map(row=>row.id));
  const names=new Set<unknown>(),accounts=new Set<unknown>();
  for(const row of tables.ghost_signal_players){
    if(row.merged_into!==null&&!players.has(row.merged_into))throw invalid();
    if(row.name_key!==null){if(names.has(row.name_key))throw invalid();names.add(row.name_key);}
    if(row.account_id!==null){if(accounts.has(row.account_id))throw invalid();accounts.add(row.account_id);}
  }
  for(const row of tables.ghost_signal_progress)if(!sessions.has(row.session_id))throw invalid();
  for(const row of [...tables.ghost_signal_player_sessions,...tables.ghost_signal_player_progress,...tables.ghost_signal_player_name_limits])if(!players.has(row.player_id))throw invalid();
  // Expired session links are deliberately preserved until normal cleanup;
  // historical schema did not enforce a foreign key to the raw session table.
  const snapshot=value as unknown as DatabaseSnapshot;
  if(snapshotDigest(tables,snapshot.fence)!==snapshot.digest)throw invalid();
  return structuredClone({...snapshot,tables:normalized(tables)});
}

function selection(table:typeof TRANSFER_TABLES[number],schema:'public'|'ghost_signal'):string{
  return `SELECT ${table.columns.map(column=>table.numeric.includes(column)||table.timestamps.includes(column)?`${column}::text AS ${column}`:column).join(',')} FROM ${schema}.${table.name}`;
}
function rows(table:typeof TRANSFER_TABLES[number],source:Record<string,unknown>[]):Record<string,unknown>[] {
  return source.map(row=>Object.fromEntries(table.columns.map(column=>[column,
    table.numeric.includes(column)?Number(row[column]):table.timestamps.includes(column)?new Date(row[column] as string).toISOString():row[column],
  ])));
}
function fenceRow(row:Record<string,unknown>|undefined):TransferFence{
  if(!row||row.frozen!==true||!text(row.generation)||!row.frozen_at)throw new Error('Source database must have a confirmed write fence before export.');
  const frozenAt=new Date(row.frozen_at as string).toISOString();return {frozen:true,frozenAt,generation:row.generation};
}
/** One read-only repeatable-read snapshot; no source DDL, writes, cleanup or thaw. */
export async function exportNeonSnapshot(connectionString:string):Promise<DatabaseSnapshot>{
  const sql=neon(connectionString);
  const statements=[sql.query('SELECT frozen,frozen_at::text AS frozen_at,generation FROM public.ghost_signal_transfer_fence WHERE id=1'),
    sql.query(FENCE_PROOF_SQL,[[...FENCED_TABLES]]),
    ...TRANSFER_TABLES.map(table=>sql.query(selection(table,'public')))];
  const result=await sql.transaction(statements,{isolationLevel:'RepeatableRead',readOnly:true,fetchOptions:{signal:AbortSignal.timeout(30000)}});
  const fence=fenceRow(result[0][0]);
  validateFenceProof(result[1]);
  return makeSnapshot(Object.fromEntries(TRANSFER_TABLES.map((table,index)=>[table.name,rows(table,result[index+2])])) as DatabaseSnapshot['tables'],fence);
}
async function destinationTables(tx:PostgresQuery):Promise<DatabaseSnapshot['tables']>{
  const result:Partial<DatabaseSnapshot['tables']>={};
  for(const table of TRANSFER_TABLES)result[table.name]=rows(table,await tx.query(selection(table,'ghost_signal')));
  return result as DatabaseSnapshot['tables'];
}
export async function verifyDestination(database:PostgresDatabase,value:unknown):Promise<void>{
  const snapshot=validateDatabaseSnapshot(value);
  await database.withTransaction(async tx=>{
    const read=await destinationTables(tx);
    if(snapshotDigest(read,snapshot.fence)!==snapshot.digest)throw new Error('Destination data differs from the frozen source snapshot.');
  },{readOnly:true,isolation:'repeatable read'});
}
/** Destination must already be explicitly migrated and have no player/session data. */
export async function importDatabaseSnapshot(database:PostgresDatabase,value:unknown):Promise<void>{
  const snapshot=validateDatabaseSnapshot(value);
  await database.withTransaction(async tx=>{
    await tx.query('SELECT pg_advisory_xact_lock(1684238707,1)');
    await tx.query(`LOCK TABLE ${TRANSFER_TABLES.map(table=>'ghost_signal.'+table.name).join(',')} IN ACCESS EXCLUSIVE MODE`);
    const existing=await destinationTables(tx);
    if(existing.ghost_signal_schema[0]?.version!==1||existing.ghost_signal_community_schema[0]?.version!==1
      ||TRANSFER_TABLES.some(table=>!table.name.endsWith('_schema')&&existing[table.name].length!==0))throw new Error('Destination must be empty; transfer never overwrites existing data.');
    for(const table of TRANSFER_TABLES){
      if(table.name.endsWith('_schema'))continue;
      for(const row of snapshot.tables[table.name]){
        // Merged-player self references are restored after all players exist.
        // Postgres.js serializes the JSONB object once; canonical progress is
        // TEXT and deliberately retains its original JSON string bytes.
        const parameters=table.columns.map(column=>table.name==='ghost_signal_players'&&column==='merged_into'?null:row[column]);
        await tx.query(`INSERT INTO ghost_signal.${table.name}(${table.columns.join(',')}) VALUES(${table.columns.map((_,index)=>'$'+(index+1)).join(',')})`,parameters);
      }
      if(table.name==='ghost_signal_players')for(const row of snapshot.tables[table.name])if(row.merged_into!==null)
        await tx.query('UPDATE ghost_signal.ghost_signal_players SET merged_into=$2 WHERE id=$1',[row.id,row.merged_into]);
    }
    const imported=await destinationTables(tx);
    if(snapshotDigest(imported,snapshot.fence)!==snapshot.digest)throw new Error('Destination verification failed; the import was rolled back.');
  }); // READ COMMITTED sees all writes committed before the exclusive locks.
}
export async function verifyFrozenSource(connectionString:string,value:unknown):Promise<void>{
  const expected=validateDatabaseSnapshot(value),fresh=await exportNeonSnapshot(connectionString);
  if(fresh.digest!==expected.digest)throw new Error('Frozen source changed; cutover is unsafe.');
}
