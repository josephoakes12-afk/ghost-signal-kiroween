// Fixed primary Google proof boundary. No provider flag, endpoint override or route.
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { AppleBudget } from './apple-budget.js';

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const MAX_TOKEN=16_384,MAX_KEYS=8,MAX_BODY=32_768,SKEW=30,MAX_AGE=300;
export class GoogleProviderProofError extends Error {
  constructor(readonly code:'GOOGLE_PROOF_INVALID'|'GOOGLE_KEYS_UNAVAILABLE') {
    super('Google account verification could not be completed.');this.name='GoogleProviderProofError';
  }
}
const invalid=()=>new GoogleProviderProofError('GOOGLE_PROOF_INVALID');
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();
  const result:Record<string,unknown>=Object.create(null);
  for(const [name,d]of Object.entries(Object.getOwnPropertyDescriptors(value))){if(!Object.hasOwn(d,'value'))throw invalid();result[name]=d.value;}
  return result;
}
function encoded(value:unknown,max:number):Buffer{
  if(typeof value!=='string'||!value.length||value.length>max||!/^[A-Za-z0-9_-]+$/.test(value))throw invalid();
  const b=Buffer.from(value,'base64url');if(b.toString('base64url')!==value)throw invalid();return b;
}
const text=(v:unknown,max=255):v is string=>typeof v==='string'&&new RegExp('^[\\x21-\\x7e]{1,'+max+'}$').test(v);
const client=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,200}\.apps\.googleusercontent\.com$/.test(v);
const seconds=(now:Date)=>{if(!(now instanceof Date)||!Number.isFinite(now.getTime()))throw invalid();return Math.floor(now.getTime()/1000);};
function jsonBytes(bytes:Uint8Array){try{return record(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));}catch{throw invalid();}}
function keys(value:unknown):ReadonlyMap<string,KeyObject>{
  const r=record(value);if(Object.keys(r).join(',')!=='keys'||!Array.isArray(r.keys)||r.keys.length<1||r.keys.length>MAX_KEYS)throw invalid();
  const result=new Map<string,KeyObject>();
  for(const v of r.keys){
    const k=record(v);if(Object.keys(k).some(x=>!['kty','kid','use','alg','n','e'].includes(x))||k.kty!=='RSA'||k.alg!=='RS256'||k.use!=='sig'
      ||typeof k.kid!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(k.kid)||result.has(k.kid))throw invalid();
    const n=encoded(k.n,684),e=encoded(k.e,8);if(n.length<256||n.length>512||n[0]<128||e.toString('hex')!=='010001')throw invalid();
    try{const key=createPublicKey({key:{kty:'RSA',n:k.n as string,e:k.e as string},format:'jwk'});
      if(key.asymmetricKeyType!=='rsa'||(key.asymmetricKeyDetails?.modulusLength??0)<2048)throw invalid();result.set(k.kid,key);
    }catch{throw invalid();}
  }
  return result;
}
export interface GoogleAudienceProfile {
  /** Exact server-selected ID; native platform or returned token cannot select it. */
  audience:string;
  authorizedParties:readonly string[];
  /** Explicit compatibility decision after configured client/real token readback. */
  allowMissingAuthorizedParty:boolean;
}
function profiles(input:readonly GoogleAudienceProfile[]):ReadonlyMap<string,GoogleAudienceProfile>{
  if(!Array.isArray(input)||input.length<1||input.length>4)throw new TypeError('Explicit bounded Google audience profiles are required.');
  const result=new Map<string,GoogleAudienceProfile>();
  for(const raw of input){
    const v=record(raw);if(Object.keys(v).sort().join(',')!=='allowMissingAuthorizedParty,audience,authorizedParties'||!client(v.audience)
      ||typeof v.allowMissingAuthorizedParty!=='boolean'||!Array.isArray(v.authorizedParties)||v.authorizedParties.length<1||v.authorizedParties.length>4
      ||v.authorizedParties.some(x=>!client(x))||new Set(v.authorizedParties).size!==v.authorizedParties.length||result.has(v.audience))throw new TypeError('Invalid explicit Google audience/authorized-party profile.');
    result.set(v.audience,Object.freeze({audience:v.audience,authorizedParties:Object.freeze([...v.authorizedParties] as string[]),allowMissingAuthorizedParty:v.allowMissingAuthorizedParty}));
  }
  return result;
}
export interface GoogleProofExpectation { audience:string;subject:string;rawNonce:string;now:Date }
export interface VerifiedGoogleProof { readonly subject:string;readonly audience:string;readonly issuedAt:number;readonly expiresAt:number }
function check(token:string,publicKeys:ReadonlyMap<string,KeyObject>,profile:GoogleAudienceProfile,expected:GoogleProofExpectation):VerifiedGoogleProof{
  if(!text(token,MAX_TOKEN)||!text(expected.subject)||typeof expected.rawNonce!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(expected.rawNonce)
    ||Buffer.from(expected.rawNonce,'base64url').toString('base64url')!==expected.rawNonce)throw invalid();
  const parts=token.split('.');if(parts.length!==3)throw invalid();
  const header=jsonBytes(encoded(parts[0],1024)),payload=jsonBytes(encoded(parts[1],MAX_TOKEN));
  if(Object.keys(header).some(x=>!['alg','kid','typ'].includes(x))||header.alg!=='RS256'||(header.typ!==undefined&&header.typ!=='JWT')||typeof header.kid!=='string')throw invalid();
  const key=publicKeys.get(header.kid),signature=encoded(parts[2],684);
  if(!key||signature.length!==key.asymmetricKeyDetails!.modulusLength!/8||!verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),key,signature))throw invalid();
  const now=seconds(expected.now),aud=Array.isArray(payload.aud)&&payload.aud.length===1?payload.aud[0]:payload.aud;
  // Deliberately single audience. A new multi-audience profile requires its own
  // reviewed exact tuple; merely including one expected ID is insufficient.
  if(aud!==profile.audience||payload.sub!==expected.subject||!['https://accounts.google.com','accounts.google.com'].includes(payload.iss as string)
    // Native protocol requires SHA256(rawNonce) to Google and retains rawNonce
    // for Supabase's ID-token grant comparison. Never accept the raw form here.
    ||payload.nonce!==createHash('sha256').update(expected.rawNonce).digest('hex')||!Number.isSafeInteger(payload.iat)||!Number.isSafeInteger(payload.exp)
    ||Number(payload.iat)>now+SKEW||now-Number(payload.iat)>MAX_AGE||Number(payload.exp)<=now||Number(payload.exp)<=Number(payload.iat)
    ||Number(payload.exp)-Number(payload.iat)>3600
    ||(payload.nbf!==undefined&&(!Number.isSafeInteger(payload.nbf)||Number(payload.nbf)>now+SKEW))
    ||(payload.azp===undefined?!profile.allowMissingAuthorizedParty:!client(payload.azp)||!profile.authorizedParties.includes(payload.azp)))throw invalid();
  return Object.freeze({subject:expected.subject,audience:profile.audience,issuedAt:Number(payload.iat),expiresAt:Number(payload.exp)});
}
/** Pure deterministic protocol tests may supply trusted public keys. Production
 * orchestration uses the fixed HTTPS client below, never client-selected JWKS. */
export function verifyGoogleProviderToken(token:string,jwks:unknown,profile:GoogleAudienceProfile,expected:GoogleProofExpectation){
  try{const configured=profiles([profile]).get(expected.audience);if(!configured)throw invalid();return check(token,keys(jwks),configured,expected);}catch{throw invalid();}
}
function abortable<T>(pending:Promise<T>,signal:AbortSignal,onAbort?:()=>void):Promise<T>{
  return new Promise<T>((resolve,reject)=>{
    const abort=()=>{try{onAbort?.();}finally{reject(new Error('Bounded Google request stopped.'));}};
    if(signal.aborted){abort();return;}signal.addEventListener('abort',abort,{once:true});
    pending.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}
export class GoogleProviderProofVerifier {
  readonly #profiles:ReadonlyMap<string,GoogleAudienceProfile>;
  readonly #fetch:typeof fetch;
  readonly #timeout:number;
  readonly #clock:()=>Date;
  constructor(options:{profiles:readonly GoogleAudienceProfile[];fetchImpl?:typeof fetch;timeoutMs?:number;clock?:()=>Date}){
    this.#profiles=profiles(options.profiles);this.#fetch=options.fetchImpl??fetch;this.#timeout=options.timeoutMs??5000;
    this.#clock=options.clock??(()=>new Date());
    if(typeof this.#fetch!=='function'||typeof this.#clock!=='function'||!Number.isInteger(this.#timeout)||this.#timeout<10||this.#timeout>5000)throw new TypeError('Use a bounded fixed Google key request.');
  }
  async verify(token:string,expected:GoogleProofExpectation,budget:AppleBudget):Promise<VerifiedGoogleProof>{
    if(!(budget instanceof AppleBudget))throw new TypeError('A shared bounded provider budget is required.');
    const value=record(expected),profile=this.#profiles.get(value.audience as string);
    if(!profile||Object.keys(value).sort().join(',')!=='audience,now,rawNonce,subject'||!(value.now instanceof Date)
      ||typeof value.rawNonce!=='string')throw invalid();
    const captured={audience:profile.audience,subject:value.subject as string,rawNonce:value.rawNonce as string,now:new Date((value.now as Date)?.getTime())};
    const started=performance.now();
    // Reject malformed inputs before a network request; signature follows keys.
    if(!text(token,MAX_TOKEN)||!text(captured.subject)||!/^[A-Za-z0-9_-]{43}$/.test(captured.rawNonce))throw invalid();seconds(captured.now);budget.assert();
    const signal=AbortSignal.any([AbortSignal.timeout(Math.min(this.#timeout,budget.remaining())),budget.signal()]);let reader:ReadableStreamDefaultReader<Uint8Array>|undefined;
    let parsed:ReadonlyMap<string,KeyObject>;
    try{
      const response=await abortable(this.#fetch(GOOGLE_JWKS_URL,{method:'GET',redirect:'error',cache:'no-store',headers:{Accept:'application/json'},signal}),signal);
      const type=response.headers.get('content-type'),length=response.headers.get('content-length');
      if(response.status!==200||response.redirected||(response.url!==''&&response.url!==GOOGLE_JWKS_URL)||!type||type.length>128||type.split(';',1)[0].trim().toLowerCase()!=='application/json'
        ||(length!==null&&(!/^\d+$/.test(length)||Number(length)>MAX_BODY)))throw new Error();
      const chunks:Uint8Array[]=[];let total=0;reader=response.body?.getReader();
      if(reader)for(;;){const item=await abortable(reader.read(),signal,()=>{void reader?.cancel().catch(()=>{});});if(item.done)break;total+=item.value.byteLength;if(total>MAX_BODY)throw new Error();chunks.push(item.value);}
      parsed=keys(jsonBytes(Buffer.concat(chunks)));
    }catch{throw new GoogleProviderProofError('GOOGLE_KEYS_UNAVAILABLE');}
    finally{if(reader)void reader.cancel().catch(()=>{});}
    budget.assert();const fresh=this.#clock();seconds(fresh);
    return check(token,parsed,profile,{...captured,now:new Date(Math.max(fresh.getTime(),captured.now.getTime()+Math.floor(performance.now()-started)))});
  }
}
