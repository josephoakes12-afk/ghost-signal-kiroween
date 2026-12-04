// Auth tokens remain encrypted in server-only cookies; the existing guest cookie is separate.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ApiError } from './types.js';

export interface AuthSessionCookie {
  version: 1; accessToken: string; refreshToken: string; expiresAt: number;
  recoveryUntil: number | null;
}
export const AUTH_PROVIDER_CONTEXT_MS=24*3600000;
export interface AuthProviderContextCookie{version:1;seed:string;expiresAt:number}
export interface AuthProviderFlowProof{intent:string;contextHash:string;configurationHash:string}
export type AuthFlowCookie = { version: 1; verifier: string; expiresAt: number } & (
  { email: string; purpose: 'signup' | 'recovery' }
  | { purpose: 'oauth'; provider: 'google' | 'apple'; authorizationUrl: string;proof?:AuthProviderFlowProof;callback?:'reconnect' }
);

function validSession(value: unknown): value is AuthSessionCookie {
  const data = value as Partial<AuthSessionCookie> | null;
  return !!data && data.version === 1 && typeof data.accessToken === 'string' && data.accessToken.length >= 20
    && data.accessToken.length <= 3000 && typeof data.refreshToken === 'string' && data.refreshToken.length >= 10
    && data.refreshToken.length <= 512 && Number.isSafeInteger(data.expiresAt) && (data.expiresAt ?? 0) > 0
    && (data.recoveryUntil === null || (Number.isSafeInteger(data.recoveryUntil) && (data.recoveryUntil ?? 0) > 0));
}
function validFlow(value: unknown): value is AuthFlowCookie {
  const data = value as Record<string, unknown> | null;
  if (!data || data.version !== 1 || typeof data.verifier !== 'string' || data.verifier.length < 20
    || data.verifier.length > 512 || !Number.isSafeInteger(data.expiresAt)) return false;
  if(data.proof!==undefined){const proof=data.proof as Record<string,unknown>|null;if(data.purpose!=='oauth'||!proof||typeof proof!=='object'||Object.keys(proof).sort().join(',')!=='configurationHash,contextHash,intent'
    ||typeof proof.intent!=='string'||!/^gspi1\.[A-Za-z0-9_-]{43}$/.test(proof.intent)||Buffer.from(proof.intent.slice(6),'base64url').toString('base64url')!==proof.intent.slice(6)
    ||typeof proof.contextHash!=='string'||!/^[a-f0-9]{64}$/.test(proof.contextHash)||typeof proof.configurationHash!=='string'||!/^[a-f0-9]{64}$/.test(proof.configurationHash))return false;}
  if(data.callback!==undefined&&(data.callback!=='reconnect'||data.purpose!=='oauth'||data.provider!=='google'||data.proof===undefined))return false;
  return data.purpose === 'oauth'
    ? ['google', 'apple'].includes(String(data.provider)) && typeof data.authorizationUrl === 'string' && data.authorizationUrl.length <= 1800
    : ['signup', 'recovery'].includes(String(data.purpose)) && typeof data.email === 'string' && data.email.length <= 254;
}
function validProviderContext(value:unknown):value is AuthProviderContextCookie{
  const data=value as AuthProviderContextCookie|null;
  return !!data&&typeof data==='object'&&!Array.isArray(data)&&Object.keys(data).sort().join(',')==='expiresAt,seed,version'&&data.version===1
    &&typeof data.seed==='string'&&/^[A-Za-z0-9_-]{43}$/.test(data.seed)&&Buffer.from(data.seed,'base64url').toString('base64url')===data.seed
    &&Number.isSafeInteger(data.expiresAt)&&data.expiresAt>0&&data.expiresAt<=8640000000000000;
}

export class AuthCookies {
  readonly sessionName: string;
  readonly flowName: string;
  readonly providerContextName:string;
  private readonly key: Buffer;
  private readonly scope: string;
  constructor(secret: string, secure: boolean) {
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32) throw new TypeError('A strong auth cookie secret is required.');
    this.key = createHash('sha256').update(secret).digest();
    this.sessionName = secure ? '__Host-gs_auth' : 'gs_auth';
    this.flowName = secure ? '__Host-gs_auth_flow' : 'gs_auth_flow';
    this.providerContextName=secure?'__Host-gs_auth_context':'gs_auth_context';
    this.scope = `${secure ? 'Path=/; Secure' : 'Path=/api'}; HttpOnly; SameSite=Lax`;
  }
  private read(req: IncomingMessage, name: string): string | null {
    const values = (req.headers.cookie ?? '').split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
    if (!values.length) return null;
    if (values.length !== 1) throw new Error('Invalid auth cookie.');
    const value = values[0].slice(name.length + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 3800) throw new Error('Invalid auth cookie.');
    return value;
  }
  private seal(value: unknown, origin: string, name: string): string {
    const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(`ghost-signal:${name}:${origin}`));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    const encoded = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
    if (encoded.length > 3800) throw new ApiError(503, 'AUTH_UNAVAILABLE', 'Account sign-in is temporarily unavailable.');
    return encoded;
  }
  private open(value: string, origin: string, name: string): unknown {
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value || bytes.length < 29) throw new Error('Invalid auth cookie.');
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`ghost-signal:${name}:${origin}`)); cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  }
  private append(res: ServerResponse, cookie: string): void {
    const prior = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(Array.isArray(prior) ? prior.map(String) : prior ? [String(prior)] : []), cookie]);
    res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('Pragma', 'no-cache'); res.setHeader('Expires', '0');
  }
  getSession(req: IncomingMessage, origin: string): AuthSessionCookie | null {
    const value = this.read(req, this.sessionName); if (value === null) return null;
    const data = this.open(value, origin, this.sessionName);
    if (!validSession(data)) throw new Error('Invalid auth cookie.');
    return data;
  }
  setSession(res: ServerResponse, origin: string, session: AuthSessionCookie): void {
    if (!validSession(session)) throw new Error('Invalid provider session.');
    this.append(res, `${this.sessionName}=${this.seal(session, origin, this.sessionName)}; ${this.scope}; Max-Age=15552000`);
  }
  clearSession(res: ServerResponse): void { this.append(res, `${this.sessionName}=; ${this.scope}; Max-Age=0`); }
  getFlow(req: IncomingMessage, origin: string, now: Date): AuthFlowCookie | null {
    const value = this.read(req, this.flowName); if (value === null) return null;
    const data = this.open(value, origin, this.flowName);
    if (!validFlow(data) || data.expiresAt <= now.getTime()) throw new Error('Invalid auth flow.');
    return data;
  }
  setFlow(res: ServerResponse, origin: string, flow: AuthFlowCookie): void {
    if (!validFlow(flow)) throw new Error('Invalid auth flow.');
    this.append(res, `${this.flowName}=${this.seal(flow, origin, this.flowName)}; ${this.scope}; Max-Age=1800`);
  }
  clearFlow(res: ServerResponse): void { this.append(res, `${this.flowName}=; ${this.scope}; Max-Age=0`); }
  /** Read only; never mint/refresh this context on page arrival. Expired but
   * authentic contexts are distinguished by the explicit-start caller. */
  getProviderContext(req:IncomingMessage,origin:string):AuthProviderContextCookie|null{
    const value=this.read(req,this.providerContextName);if(value===null)return null;
    const data=this.open(value,origin,this.providerContextName);if(!validProviderContext(data))throw new Error('Invalid provider context cookie.');return data;
  }
  setProviderContext(res:ServerResponse,origin:string,value:AuthProviderContextCookie,now:Date):void{
    if(!validProviderContext(value)||!Number.isSafeInteger(now.getTime())||value.expiresAt<=now.getTime()||value.expiresAt>now.getTime()+AUTH_PROVIDER_CONTEXT_MS)throw new Error('Invalid provider context lifetime.');
    this.append(res,`${this.providerContextName}=${this.seal(value,origin,this.providerContextName)}; ${this.scope}; Max-Age=${Math.floor((value.expiresAt-now.getTime())/1000)}`);
  }
  clearProviderContext(res:ServerResponse):void{this.append(res,`${this.providerContextName}=; ${this.scope}; Max-Age=0`);}
}
