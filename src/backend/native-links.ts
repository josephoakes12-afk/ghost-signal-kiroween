// Public native callback/association adapters only. No Auth exchange, cookies,
// session work, environment reads, registration or filesystem effects.
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const NATIVE_CALLBACK_PATH='/auth/native/callback';
export const APPLE_ASSOCIATION_PATH='/.well-known/apple-app-site-association';
export const ANDROID_ASSOCIATION_PATH='/.well-known/assetlinks.json';
type LinkPath=typeof NATIVE_CALLBACK_PATH|typeof APPLE_ASSOCIATION_PATH|typeof ANDROID_ASSOCIATION_PATH;
export interface NativeLinkConfiguration {
  origin:string;
  callbackEnabled?:boolean;
  ios?:{verified:true;applicationIdentifierPrefix:string;bundleIdentifier:string};
  android?:{verified:true;packageName:string;sha256CertFingerprints:readonly string[]};
}
export interface NativeLinkArtifact {body:string;headers:Readonly<Record<string,string>>}
export interface NativeLinkArtifacts {origin:string|null;routes:Readonly<Partial<Record<LinkPath,NativeLinkArtifact>>>}
const invalid=()=>new TypeError('Invalid verified native link configuration.');
function record(input:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!input||typeof input!=='object'||Array.isArray(input))throw invalid();
  const copy:Record<string,unknown>=Object.create(null);
  for(const key of Reflect.ownKeys(input)){
    if(typeof key!=='string'||!keys.includes(key))throw invalid();const descriptor=Object.getOwnPropertyDescriptor(input,key);
    if(!descriptor||!('value'in descriptor))throw invalid();copy[key]=descriptor.value;
  }
  return copy;
}
const SECURITY=Object.freeze({'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
  'Strict-Transport-Security':'max-age=31536000',
  'Content-Security-Policy':"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()','X-Robots-Tag':'noindex, nofollow, noarchive'});
// No URL value is read. Replacing the current history entry also removes any
// fragment, which the browser never sends to this server.
const SCRUB="try{history.replaceState(null,'','"+NATIVE_CALLBACK_PATH+"')}catch{}";
const STYLE='body{margin:0;background:#131b17;color:#f3efdf;font:17px/1.6 system-ui,sans-serif}main{max-width:30rem;margin:16vh auto;padding:2rem}h1{font:2.4rem/1.15 Georgia,serif}a{color:#dbba76;text-underline-offset:.2em}a:focus-visible{outline:2px solid currentColor;outline-offset:5px}';
const sha=(text:string)=>createHash('sha256').update(text).digest('base64');
const CALLBACK_HTML='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Return to Ghost Signal</title><style>'+STYLE+'</style><script>'+SCRUB+'</script></head><body><main><h1>Return to Ghost Signal</h1><p>Open this link on the device where you started signing in.</p><p>Return to the app and try again if needed. You can close this page.</p><a href="/">Back to Ghost Signal</a></main></body></html>';
function artifact(body:string,callback=false):NativeLinkArtifact{
  if(Buffer.byteLength(body)>8192)throw invalid();
  return Object.freeze({body,headers:Object.freeze({...SECURITY,'Content-Type':callback?'text/html; charset=utf-8':'application/json; charset=utf-8',
    'Cache-Control':callback?'no-store':'public, max-age=300',
    ...(callback?{'Content-Security-Policy':SECURITY['Content-Security-Policy']+"; script-src 'sha256-"+sha(SCRUB)+"'; style-src 'sha256-"+sha(STYLE)+"'"}:{})})});
}
function fingerprints(input:unknown):string[]{
  if(!Array.isArray(input)||input.length<1||input.length>2)throw invalid();
  const result:string[]=[];
  if(Reflect.ownKeys(input).some(key=>key!=='length'&&key!=='0'&&key!=='1'))throw invalid();
  for(let i=0;i<input.length;i++){
    const descriptor=Object.getOwnPropertyDescriptor(input,String(i));
    if(!descriptor||!('value'in descriptor)||typeof descriptor.value!=='string'||!/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(descriptor.value))throw invalid();
    result.push(descriptor.value);
  }
  if(new Set(result).size!==result.length)throw invalid();return result;
}
/** Deterministic public strings for root-owned hosting/build adapters. */
export function buildNativeLinkArtifacts(input?:NativeLinkConfiguration|null):NativeLinkArtifacts{
  const routes:Partial<Record<LinkPath,NativeLinkArtifact>>=Object.create(null);
  if(input===undefined||input===null)return Object.freeze({origin:null,routes:Object.freeze(routes)});
  const config=record(input,['origin','callbackEnabled','ios','android']);let origin:URL;
  try{if(typeof config.origin!=='string'||config.origin.length>2048)throw invalid();origin=new URL(config.origin);}catch{throw invalid();}
  if(origin.protocol!=='https:'||origin.origin!==config.origin||origin.username||origin.password)throw invalid();
  if(config.callbackEnabled!==undefined&&typeof config.callbackEnabled!=='boolean')throw invalid();
  if(config.callbackEnabled!==true){if(config.ios!==undefined||config.android!==undefined)throw invalid();return Object.freeze({origin:origin.origin,routes:Object.freeze(routes)});}
  routes[NATIVE_CALLBACK_PATH]=artifact(CALLBACK_HTML,true);
  if(config.ios!==undefined){
    const ios=record(config.ios,['verified','applicationIdentifierPrefix','bundleIdentifier']);
    if(ios.verified!==true||typeof ios.applicationIdentifierPrefix!=='string'||!/^[A-Z0-9]{10}$/.test(ios.applicationIdentifierPrefix)
      ||typeof ios.bundleIdentifier!=='string'||ios.bundleIdentifier.length>255||!/^[A-Za-z0-9][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*)+$/.test(ios.bundleIdentifier))throw invalid();
    routes[APPLE_ASSOCIATION_PATH]=artifact(JSON.stringify({applinks:{details:[{appIDs:[ios.applicationIdentifierPrefix+'.'+ios.bundleIdentifier],components:[{'/':NATIVE_CALLBACK_PATH}]}]}}));
  }
  if(config.android!==undefined){
    const android=record(config.android,['verified','packageName','sha256CertFingerprints']);
    if(android.verified!==true||typeof android.packageName!=='string'||android.packageName.length>255||!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(android.packageName))throw invalid();
    routes[ANDROID_ASSOCIATION_PATH]=artifact(JSON.stringify([{relation:['delegate_permission/common.handle_all_urls'],target:{namespace:'android_app',package_name:android.packageName,sha256_cert_fingerprints:fingerprints(android.sha256CertFingerprints)},
      relation_extensions:{'delegate_permission/common.handle_all_urls':{dynamic_app_link_components:[{'/':NATIVE_CALLBACK_PATH},{'/':'*',exclude:true}]}}}]));
  }
  return Object.freeze({origin:origin.origin,routes:Object.freeze(routes)});
}
/** False leaves unrelated browser routes completely untouched. */
export function createNativeLinkHandler(configuration?:NativeLinkConfiguration|null){
  const built=buildNativeLinkArtifacts(configuration);
  return async(req:IncomingMessage,res:ServerResponse):Promise<boolean>=>{
    const raw=req.url??'',path=raw.split('?',1)[0];
    if(path!==NATIVE_CALLBACK_PATH&&!path.startsWith('/auth/native/')&&path!=='/auth/native'
      &&!path.startsWith(APPLE_ASSOCIATION_PATH)&&!path.startsWith(ANDROID_ASSOCIATION_PATH))return false;
    const fail=(status:number,message:string)=>{
      req.resume();res.writeHead(status,{...SECURITY,'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end(req.method==='HEAD'?undefined:message);
    };
    if(!built.origin){fail(404,'Not found');return true;}
    if(req.headers.host!==new URL(built.origin).host){fail(403,'Invalid host');return true;}
    for(const name of ['host','content-length','transfer-encoding'])if(req.rawHeaders.filter((v,i)=>i%2===0&&v.toLowerCase()===name).length>1){fail(400,'Invalid request');return true;}
    if(raw.length>2048||/[\\\x00-\x20#]/.test(raw)){fail(404,'Not found');return true;}
    const selected=built.routes[path as LinkPath];
    if(!selected||(path!==NATIVE_CALLBACK_PATH&&raw.includes('?'))){fail(404,'Not found');return true;}
    if(req.method!=='GET'&&req.method!=='HEAD'){res.setHeader('Allow','GET, HEAD');fail(405,'Method not allowed');return true;}
    if(req.headers['transfer-encoding']||(req.headers['content-length']!==undefined&&req.headers['content-length']!=='0')){
      res.setHeader('Connection','close');fail(400,'Unexpected body');return true;
    }
    res.writeHead(200,{...selected.headers,'Content-Length':Buffer.byteLength(selected.body)});res.end(req.method==='HEAD'?undefined:selected.body);return true;
  };
}
