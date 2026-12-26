import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {readJson} from './worker-state.mjs';

export const LITELLM_PRICING_URL='https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const PRICING_REFRESH_INTERVAL_MS=24*60*60*1000;
export const PRICING_CACHE_FILENAME='pricing-cache.json';
const MAX_PRICING_BYTES=8*1024*1024;
const ALLOWED_MODES=new Set(['chat','responses','completion']);
const OFFICIAL_PREFIXES=new Set(['gemini','anthropic','openai']);
const NON_OFFICIAL_DOT_PREFIX=/^(?:us|eu|au|jp|ap|apac|ca|in|us-gov|global|anthropic|amazon|meta|mistral|cohere|ai21|deepseek|qwen|moonshot)\./i;

const nonNeg=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;

export function atomicCompactJson(file,value){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const tmp=file+'.'+process.pid+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(value),'utf8');
  fs.renameSync(tmp,file);
}

function isOfficialPricingKey(lowerKey){
  const slash=lowerKey.indexOf('/');
  if(slash>=0){
    const prefix=lowerKey.slice(0,slash);
    const rest=lowerKey.slice(slash+1);
    return OFFICIAL_PREFIXES.has(prefix)&&!rest.includes('/');
  }
  return !NON_OFFICIAL_DOT_PREFIX.test(lowerKey);
}

export function slimPricingTable(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const models={};
  let count=0;
  for(const [key,entry] of Object.entries(raw)){
    if(key==='sample_spec'||!entry||typeof entry!=='object')continue;
    const lowerKey=key.toLowerCase();
    if(!isOfficialPricingKey(lowerKey))continue;
    if(typeof entry.mode==='string'&&entry.mode&&!ALLOWED_MODES.has(entry.mode))continue;
    const input=nonNeg(entry.input_cost_per_token);
    const output=nonNeg(entry.output_cost_per_token);
    if(input===null||output===null)continue;
    const compact={in:input,out:output};
    const cr=nonNeg(entry.cache_read_input_token_cost);
    const cw=nonNeg(entry.cache_creation_input_token_cost);
    const cw1h=nonNeg(entry.cache_creation_input_token_cost_above_1hr);
    const in200k=nonNeg(entry.input_cost_per_token_above_200k_tokens);
    const out200k=nonNeg(entry.output_cost_per_token_above_200k_tokens);
    const cr200k=nonNeg(entry.cache_read_input_token_cost_above_200k_tokens);
    const cw200k=nonNeg(entry.cache_creation_input_token_cost_above_200k_tokens);
    const cw1h200k=nonNeg(entry.cache_creation_input_token_cost_above_1hr_above_200k_tokens);
    if(cr!==null)compact.cr=cr;
    if(cw!==null)compact.cw=cw;
    if(cw1h!==null)compact.cw1h=cw1h;
    if(in200k!==null)compact.in200k=in200k;
    if(out200k!==null)compact.out200k=out200k;
    if(cr200k!==null)compact.cr200k=cr200k;
    if(cw200k!==null)compact.cw200k=cw200k;
    if(cw1h200k!==null)compact.cw1h200k=cw1h200k;
    models[lowerKey]=compact;
    count++;
  }
  return count>0?models:null;
}

export function loadPricingCache(dataDir){
  const file=path.join(dataDir,PRICING_CACHE_FILENAME);
  const parsed=readJson(file);
  if(!parsed||typeof parsed!=='object'||!parsed.models||typeof parsed.models!=='object')return null;
  const fetchedAt=typeof parsed.fetchedAt==='number'&&Number.isFinite(parsed.fetchedAt)?parsed.fetchedAt:null;
  if(fetchedAt===null)return null;
  return {fetchedAt,source:typeof parsed.source==='string'?parsed.source:'litellm',models:parsed.models};
}

export async function ensurePricing(dataDir,{now=Date.now(),fetchImpl=globalThis.fetch,url=LITELLM_PRICING_URL,force=false,timeoutMs=12000}={}){
  const cached=dataDir?loadPricingCache(dataDir):null;
  const fresh=cached&&now-cached.fetchedAt>=0&&now-cached.fetchedAt<PRICING_REFRESH_INTERVAL_MS;
  if(fresh&&!force){
    return {models:cached.models,updatedAt:cached.fetchedAt,stale:false,source:'litellm-cache',fetched:false};
  }
  if(typeof fetchImpl!=='function'){
    return cached
      ?{models:cached.models,updatedAt:cached.fetchedAt,stale:true,source:'litellm-cache',fetched:false,error:'pricing-fetch-unavailable'}
      :{models:{},updatedAt:null,stale:true,source:'unavailable',fetched:false,error:'pricing-fetch-unavailable'};
  }
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{
    // Privacy: plain GET with zero user/device/model identifiers.
    const response=await fetchImpl(url,{method:'GET',signal:controller.signal});
    if(!response?.ok)throw new Error('HTTP '+(response?.status??'error'));
    const text=await response.text();
    if(Buffer.byteLength(text,'utf8')>MAX_PRICING_BYTES)throw new Error('Pricing table too large');
    const models=slimPricingTable(JSON.parse(text));
    if(!models)throw new Error('Invalid pricing payload');
    if(dataDir){
      fs.mkdirSync(dataDir,{recursive:true});
      atomicCompactJson(path.join(dataDir,PRICING_CACHE_FILENAME),{version:1,source:'litellm',fetchedAt:now,models});
    }
    return {models,updatedAt:now,stale:false,source:'litellm',fetched:true};
  }catch{
    if(cached){
      return {models:cached.models,updatedAt:cached.fetchedAt,stale:true,source:'litellm-cache',fetched:false,error:'pricing-fetch-failed'};
    }
    return {models:{},updatedAt:null,stale:true,source:'unavailable',fetched:false,error:'pricing-fetch-failed'};
  }finally{
    clearTimeout(timer);
  }
}

// Effort / routing / experiment suffixes adapted from CC Switch (MIT, farion1231/cc-switch).
const EFFORT_PARENS=/\s*\((?:low|medium|high|xhigh|minimal|thinking|orchestrator)\)\s*$/i;
const ROUTING_SUFFIX=/(?:-(?:tiered(?:-(?:minimal|low|medium|high|xhigh))?|minimal|low|medium|high|xhigh|thinking|control))+$/i;
const EFFORT_AT_MARKER=/@(?:effort-)?(?:minimal|low|medium|high|xhigh)$/i;
const ONE_M_CONTEXT_MARKER=/\[1m\]$/i;
const ISO_DATE_SUFFIX=/-\d{4}-\d{2}-\d{2}$/;
const COMPACT_DATE_SUFFIX=/-\d{8}$/;
const SHORT_DATE_SUFFIX=/-\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/;
const BEDROCK_VERSION_SUFFIX=/-v\d+$/;
const KNOWN_NAMESPACE_PREFIX=/^(?:openai|anthropic|google|gemini|moonshot|moonshotai|bedrock|global)\./i;

// Official Antigravity Orchestrator aliases -> underlying billable model (exact IDs only).
// Reference: https://antigravity.google/docs/models#orchestrator & farion1231/cc-switch native_models.rs
const AGY_EXACT_ALIASES=new Map([
  ['gemini-pro-orchestrator','gemini-4-carbon'],
  ['gemini-pro-orchestrator-argon','gemini-4-argon'],
  ['gemini-pro-orchestrator-g1-pro','gemini-4-argon'],
  ['gemini-pro-orchestrator-neon','gemini-4-neon'],
  ['gemini-flash-worker-agy','gemini-4-hydrogen'],
  ['gemini-4-hydrogen-orchestrator','gemini-4-hydrogen'],
  ['gemini-4-helium','gemini-helium']
]);

export function resolveAgyAlias(modelId){
  const lower=String(modelId??'').trim().toLowerCase();
  return AGY_EXACT_ALIASES.get(lower)??null;
}

// Convert Antigravity display names ("Gemini 3.8 Flash (High)") into IDs ("gemini-3.8-flash-high");
// already-ID strings without spaces pass through unchanged.
export function modelIdOf(display){
  const trimmed=String(display??'').trim();
  if(!trimmed)return '';
  if(!trimmed.includes(' '))return trimmed;
  return trimmed
    .toLowerCase()
    .replace(/ \(/g,'-')
    .replace(/[()]/g,'')
    .split(/\s+/)
    .filter(Boolean)
    .join('-');
}

export function stripEffortLabel(displayName){
  return String(displayName??'').trim().replace(EFFORT_PARENS,'').trim();
}

export function slugFromDisplayName(displayName){
  const cleaned=stripEffortLabel(displayName).toLowerCase();
  if(!cleaned)return '';
  return cleaned.replace(/[^a-z0-9._-]+/g,'-').replace(/^-+|-+$/g,'');
}

export function formatModelDisplayName(modelId){
  const raw=String(modelId??'').trim();
  if(!raw)return 'unknown';
  const base=raw.replace(COMPACT_DATE_SUFFIX,'').replace(ISO_DATE_SUFFIX,'');
  const claudeMatch=base.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
  if(claudeMatch){
    const family=claudeMatch[1][0].toUpperCase()+claudeMatch[1].slice(1).toLowerCase();
    const version=claudeMatch[3]?`${claudeMatch[2]}.${claudeMatch[3]}`:claudeMatch[2];
    const extra=claudeMatch[4]?` ${claudeMatch[4]}`:'';
    return `Claude ${family} ${version}${extra}`.trim();
  }
  const geminiMatch=base.match(/^gemini-(.+)$/i);
  if(geminiMatch){
    const parts=geminiMatch[1].split('-').filter(Boolean).map(tok=>{
      if(/^\d+(?:\.\d+)?$/.test(tok))return tok;
      if(tok.toLowerCase()==='pro')return 'Pro';
      return tok[0].toUpperCase()+tok.slice(1).toLowerCase();
    });
    return `Gemini ${parts.join(' ')}`.trim();
  }
  return base;
}

function cleanRawModelId(raw){
  let s=String(raw??'').trim();
  if(!s)return '';
  const slash=s.lastIndexOf('/');
  if(slash>=0)s=s.slice(slash+1);
  const colon=s.indexOf(':');
  if(colon>=0)s=s.slice(0,colon);
  s=s.trim().replace(EFFORT_AT_MARKER,'').replace(ONE_M_CONTEXT_MARKER,'').replace(/@/g,'-').trim().toLowerCase();
  return s;
}

function stripRoutingAndEffort(id){
  return String(id??'').replace(ROUTING_SUFFIX,'');
}

export function canonicalizeModel(responseModel,modelDisplayName,fallbackModel=null){
  const rawResponse=String(responseModel??'').trim();
  const rawDisplay=String(modelDisplayName??'').trim();
  const cleanDisplay=stripEffortLabel(rawDisplay);
  const displaySlug=slugFromDisplayName(rawDisplay);

  let modelId='';
  if(rawResponse){
    const cleaned=cleanRawModelId(rawResponse);
    modelId=stripRoutingAndEffort(cleaned);
    // Match internal variant suffixes like gemini-4-argon-d when displayName cleanly confirms the base slug.
    if(displaySlug&&modelId.startsWith(displaySlug+'-')&&modelId.slice(displaySlug.length+1).length<=2){
      modelId=displaySlug;
    }
    // Map Antigravity's gemini-4-helium to LiteLLM/transcript canonical gemini-helium.
    if(modelId==='gemini-4-helium')modelId='gemini-helium';
  }else if(displaySlug){
    modelId=stripRoutingAndEffort(displaySlug);
    if(modelId==='gemini-4-helium')modelId='gemini-helium';
  }else if(fallbackModel!==null&&fallbackModel!==undefined&&String(fallbackModel).trim()){
    modelId='model-'+String(fallbackModel).trim().toLowerCase();
  }else{
    modelId='unknown';
  }
  const displayName=cleanDisplay||formatModelDisplayName(modelId);
  return {modelId,displayName};
}

function exactOfficialMatch(models,candidate){
  if(!candidate)return null;
  const key=candidate.toLowerCase();
  for(const lookup of [key,'gemini/'+key,'anthropic/'+key,'openai/'+key]){
    const hit=models[lookup];
    if(hit&&nonNeg(hit.in)!==null&&nonNeg(hit.out)!==null)return {key:lookup,price:hit};
  }
  return null;
}

// Breadth-first candidate generator adapted from CC Switch's model_pricing_candidates:
// always tries exact raw match first, then namespace/date/effort/tiered/control/alias fallbacks.
// Never falls back across unrelated model families so genuinely unknown models stay unpriced.
function pricingCandidates(modelId,displayName=''){
  const cleaned=cleanRawModelId(modelId);
  if(!cleaned||cleaned==='unknown'||cleaned==='null'||cleaned==='none')return [];

  const seen=new Set();
  const out=[];
  const queue=[cleaned];
  const push=val=>{
    const v=String(val??'').trim().toLowerCase();
    if(v&&!seen.has(v)){seen.add(v);queue.push(v);}
  };
  seen.add(cleaned);

  while(queue.length){
    const cur=queue.shift();
    out.push(cur);

    // Strip known vendor dot prefixes (google., anthropic., bedrock., etc.) or embedded claude-.
    const claudeIdx=cur.lastIndexOf('claude-');
    if(claudeIdx>0)push(cur.slice(claudeIdx));
    if(KNOWN_NAMESPACE_PREFIX.test(cur))push(cur.replace(KNOWN_NAMESPACE_PREFIX,''));

    // Strip Bedrock -vN version suffix.
    if(BEDROCK_VERSION_SUFFIX.test(cur))push(cur.replace(BEDROCK_VERSION_SUFFIX,''));

    // Claude dotted <-> dashed spelling (claude-opus-5.5 <-> claude-opus-5-5).
    if(cur.startsWith('claude-')&&cur.includes('.'))push(cur.replace(/\./g,'-'));

    // Strip ISO YYYY-MM-DD, YYYYMMDD, and valid YYMMDD date suffixes.
    if(ISO_DATE_SUFFIX.test(cur))push(cur.replace(ISO_DATE_SUFFIX,''));
    else if(COMPACT_DATE_SUFFIX.test(cur))push(cur.replace(COMPACT_DATE_SUFFIX,''));
    else if(SHORT_DATE_SUFFIX.test(cur))push(cur.replace(SHORT_DATE_SUFFIX,''));

    // Strip effort / tiered / control / thinking suffixes.
    const stripped=stripRoutingAndEffort(cur);
    if(stripped&&stripped!==cur)push(stripped);

    // Exact official Antigravity aliases (Orchestrator planner/worker, gemini-4-helium -> gemini-helium).
    const alias=resolveAgyAlias(cur);
    if(alias)push(alias);
  }

  const slug=slugFromDisplayName(displayName);
  if(slug&&!seen.has(slug)){
    seen.add(slug);
    out.push(slug);
    const strippedSlug=stripRoutingAndEffort(slug);
    if(strippedSlug&&!seen.has(strippedSlug)){seen.add(strippedSlug);out.push(strippedSlug);}
    const slugAlias=resolveAgyAlias(strippedSlug||slug);
    if(slugAlias&&!seen.has(slugAlias)){seen.add(slugAlias);out.push(slugAlias);}
  }
  return out;
}

export function lookupModelPrice(models,modelId,displayName=''){
  if(!models||typeof models!=='object')return null;
  for(const candidate of pricingCandidates(modelId,displayName)){
    const hit=exactOfficialMatch(models,candidate);
    if(hit)return hit;
  }
  return null;
}

export function computeTokenCost(bucket,price){
  if(!price||nonNeg(price.in)===null||nonNeg(price.out)===null){
    return {priceKnown:false,estimatedCostUsd:null};
  }
  const totalIn=Math.max(0,Number(bucket.inputTokens??0));
  const totalOut=Math.max(0,Number(bucket.outputTokens??0));
  const totalCr=Math.max(0,Number(bucket.cacheReadTokens??0));
  const totalCw=Math.max(0,Number(bucket.cacheWriteTokens??0));
  // Anthropic 1-hour ephemeral cache creation is a subset of cacheWriteTokens
  // billed at 2.0x input (= 1.6x of the 5-minute 1.25x cache write rate).
  const totalCw1h=Math.min(totalCw,Math.max(0,Number(bucket.cacheWrite1hTokens??0)));

  const hiIn=Math.min(totalIn,Math.max(0,Number(bucket.input200k??0)));
  const hiOut=Math.min(totalOut,Math.max(0,Number(bucket.output200k??0)));
  const hiCr=Math.min(totalCr,Math.max(0,Number(bucket.cacheRead200k??0)));
  const hiCw=Math.min(totalCw,Math.max(0,Number(bucket.cacheWrite200k??0)));
  const hiCw1h=Math.min(hiCw,totalCw1h,Math.max(0,Number(bucket.cacheWrite1h200k??0)));

  const stdIn=Math.max(0,totalIn-hiIn);
  const stdOut=Math.max(0,totalOut-hiOut);
  const stdCr=Math.max(0,totalCr-hiCr);
  const stdCw=Math.max(0,totalCw-hiCw);
  const stdCw1h=Math.min(stdCw,Math.max(0,totalCw1h-hiCw1h));
  const stdCw5m=Math.max(0,stdCw-stdCw1h);
  const hiCw5m=Math.max(0,hiCw-hiCw1h);

  const crRate=nonNeg(price.cr)??price.in;
  const cwRate=nonNeg(price.cw)??price.in;
  const cw1hRate=nonNeg(price.cw1h)??(nonNeg(price.cw)!==null?price.cw*1.6:price.in*2);

  const in200k=nonNeg(price.in200k)??price.in;
  const out200k=nonNeg(price.out200k)??price.out;
  const cr200k=nonNeg(price.cr200k)??nonNeg(price.cr)??in200k;
  const cw200k=nonNeg(price.cw200k)??nonNeg(price.cw)??in200k;
  const cw1h200k=nonNeg(price.cw1h200k)??(nonNeg(price.cw200k)!==null?price.cw200k*1.6:cw1hRate);

  const cost=stdIn*price.in+stdOut*price.out+stdCr*crRate+stdCw5m*cwRate+stdCw1h*cw1hRate
    +hiIn*in200k+hiOut*out200k+hiCr*cr200k+hiCw5m*cw200k+hiCw1h*cw1h200k;
  if(!Number.isFinite(cost)||cost<0)return {priceKnown:false,estimatedCostUsd:null};
  return {priceKnown:true,estimatedCostUsd:Number(cost.toFixed(6))};
}
