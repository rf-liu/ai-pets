import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {callRPC,trajectorySummaries} from './gemini-usage.mjs';
import {stepMetadata} from './gemini-step-time.mjs';
import {readJson} from './worker-state.mjs';
import {
  atomicCompactJson,
  canonicalizeModel,
  computeTokenCost,
  ensurePricing,
  formatModelDisplayName,
  lookupModelPrice,
  modelIdOf,
  resolveAgyAlias
} from './model-pricing.mjs';

export const USAGE_SCAN_INTERVAL_MS=60*60*1000;
export const USAGE_STATS_FILENAME='usage-stats.json';
export const USAGE_CACHE_FILENAME='usage-stats-cache.json';
export const USAGE_WINDOW_DAYS=30;
export const USAGE_CACHE_VERSION=3;
export const USAGE_DISCLAIMER='Antigravity 为订阅制，金额按官方 API 公开单价折算，非实际扣费。';
const UUID_RE=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SESSION_ID_RE=/^[A-Za-z0-9-]+$/;
const HEX32_RE=/^[0-9a-f]{32}$/i;
const ABOVE_200K_THRESHOLD=200000;
const MAX_RPC_PAGES=64;
const RPC_CONTINUE_THRESHOLD=100;
const DEFAULT_DESKTOP_CONV_ROOT=path.join(os.homedir(),'.gemini','antigravity','conversations');
const DEFAULT_CLI_CONV_ROOT=path.join(os.homedir(),'.gemini','antigravity-cli','conversations');

// Compact tuple layout per (day, modelId):
// [0:in, 1:cr, 2:cw, 3:out, 4:respOut, 5:thinkOut, 6:in200k, 7:cr200k, 8:cw200k, 9:out200k, 10:calls]
const TUPLE_LEN=11;

export function localDateKey(ms){
  const date=new Date(ms);
  if(!Number.isFinite(date.getTime()))return null;
  const y=String(date.getFullYear()).padStart(4,'0');
  const m=String(date.getMonth()+1).padStart(2,'0');
  const d=String(date.getDate()).padStart(2,'0');
  return `${y}-${m}-${d}`;
}

export function recentDateKeys(now=Date.now(),days=7){
  const anchor=new Date(now);
  const y=anchor.getFullYear(),m=anchor.getMonth(),d=anchor.getDate();
  const keys=[];
  for(let i=0;i<days;i++){
    const date=new Date(y,m,d-i);
    keys.push(localDateKey(date.getTime()));
  }
  return keys;
}

export function startOfWindowMs(now=Date.now(),days=7){
  const anchor=new Date(now);
  return new Date(anchor.getFullYear(),anchor.getMonth(),anchor.getDate()-(days-1),0,0,0,0).getTime();
}

function safeCounter(value){
  if(typeof value==='bigint'){
    if(value<0n||value>BigInt(Number.MAX_SAFE_INTEGER))return null;
    return Number(value);
  }
  if(typeof value==='string'){
    if(!/^(?:0|[1-9]\d*)$/.test(value))return null;
    const n=Number(value);
    return Number.isSafeInteger(n)&&n>=0?n:null;
  }
  if(typeof value==='number')return Number.isSafeInteger(value)&&value>=0?value:null;
  return null;
}

function readVarint(bytes,offset,end){
  let value=0n,shift=0n;
  for(let i=0;i<10;i++){
    if(offset>=end)throw new Error('Truncated varint');
    const byte=bytes[offset++];
    value|=BigInt(byte&127)<<shift;
    if(!(byte&128))return [value,offset];
    shift+=7n;
  }
  throw new Error('Invalid varint');
}

function skipWire(bytes,wire,offset,end){
  if(wire===0){const [,next]=readVarint(bytes,offset,end);return next;}
  if(wire===1){if(offset+8>end)throw new Error('Truncated fixed64');return offset+8;}
  if(wire===5){if(offset+4>end)throw new Error('Truncated fixed32');return offset+4;}
  if(wire===2){
    const [len,after]=readVarint(bytes,offset,end);
    const next=after+Number(len);
    if(len<0n||next>end)throw new Error('Truncated bytes');
    return next;
  }
  throw new Error('Unsupported wire type');
}

function parseTimestampSubmessage(bytes,start,end){
  let offset=start;
  let seconds=0n,nanos=0;
  while(offset<end){
    const [tag,afterTag]=readVarint(bytes,offset,end);
    const field=Number(tag>>3n),wire=Number(tag&7n);
    if(!field)return null;
    if(wire===0&&(field===1||field===2)){
      const [val,next]=readVarint(bytes,afterTag,end);offset=next;
      if(field===1)seconds=BigInt.asIntN(64,val);
      else nanos=Number(BigInt.asIntN(32,val));
    }else{
      offset=skipWire(bytes,wire,afterTag,end);
    }
  }
  const ms=Number(seconds)*1000+Math.trunc(nanos/1e6);
  return Number.isFinite(ms)&&ms>0?ms:null;
}

// Antigravity StepUsage / GenerationUsage protobuf wire tags (verified against CC Switch native_models.rs & live DBs):
//   tag 1: modelEnum, tag 2: input, tag 3: billed_output, tag 4: cache_write,
//   tag 5: cache_read, tag 9: thinking, tag 10: response_output
function parseUsageSubmessage(bytes,start,end){
  let offset=start;
  let modelEnum=null,inputTokens=0,billedOutput=0,cacheWriteTokens=0,cacheReadTokens=0;
  let thinkingOutputTokens=0,responseOutputTokens=null;
  let hasOutputField=false;
  while(offset<end){
    const [tag,afterTag]=readVarint(bytes,offset,end);
    const field=Number(tag>>3n),wire=Number(tag&7n);
    if(!field)throw new Error('Invalid usage tag');
    if(wire===0){
      const [val,next]=readVarint(bytes,afterTag,end);offset=next;
      const n=safeCounter(val);
      if(n===null)continue;
      if(field===1)modelEnum=n;
      else if(field===2)inputTokens=n;
      else if(field===3){billedOutput=n;hasOutputField=true;}
      else if(field===4)cacheWriteTokens=n;
      else if(field===5)cacheReadTokens=n;
      else if(field===9)thinkingOutputTokens=n;
      else if(field===10)responseOutputTokens=n;
    }else{
      offset=skipWire(bytes,wire,afterTag,end);
    }
  }
  let outputTokens;
  if(responseOutputTokens!==null){
    const sum=responseOutputTokens+thinkingOutputTokens;
    outputTokens=hasOutputField?Math.max(billedOutput,sum):sum;
  }else if(hasOutputField){
    outputTokens=billedOutput;
  }else{
    outputTokens=thinkingOutputTokens;
  }
  return {
    modelEnum,
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    responseOutputTokens:responseOutputTokens!==null?responseOutputTokens:Math.max(0,outputTokens-thinkingOutputTokens),
    thinkingOutputTokens
  };
}

// Parse Antigravity steps.metadata protobuf (adapted from CC Switch native_models.rs):
//   tag 1: created (Timestamp)
//   tag 9: usage (StepUsage)
//   tag 20: generation (GenerationReference { tag 3: index (default 0), tag 4: source_session })
export function parseStepMetadataUsage(rawBytes){
  if(!rawBytes||!rawBytes.length)return null;
  const bytes=Buffer.isBuffer(rawBytes)?rawBytes:Buffer.from(rawBytes.buffer,rawBytes.byteOffset,rawBytes.byteLength);
  try{
    let offset=0;
    const end=bytes.length;
    let createdMs=null,usage=null,genIndex=null,sourceSession='';
    while(offset<end){
      const [tag,afterTag]=readVarint(bytes,offset,end);
      const field=Number(tag>>3n),wire=Number(tag&7n);
      if(!field)return null;
      if(field===1&&wire===2){
        const [len,s]=readVarint(bytes,afterTag,end);
        const e=s+Number(len);if(e>end)return null;
        createdMs=parseTimestampSubmessage(bytes,s,e);
        offset=e;
      }else if(field===9&&wire===2){
        const [len,s]=readVarint(bytes,afterTag,end);
        const e=s+Number(len);if(e>end)return null;
        usage=parseUsageSubmessage(bytes,s,e);
        offset=e;
      }else if(field===20&&wire===2){
        const [len,s]=readVarint(bytes,afterTag,end);
        const e=s+Number(len);if(e>end)return null;
        // Protobuf omits scalar tag 3 when generation index is 0.
        genIndex=0;
        let p=s;
        while(p<e){
          const [gt,ga]=readVarint(bytes,p,e);
          const gf=Number(gt>>3n),gw=Number(gt&7n);
          if(!gf)return null;
          if(gf===3&&gw===0){
            const [val,next]=readVarint(bytes,ga,e);p=next;
            const n=safeCounter(val);
            if(n!==null)genIndex=n;
          }else if(gf===4&&gw===2){
            const [slen,ss]=readVarint(bytes,ga,e);
            const se=ss+Number(slen);if(se>e)return null;
            if(slen<=128n)sourceSession=bytes.toString('utf8',ss,se).trim();
            p=se;
          }else{
            p=skipWire(bytes,gw,ga,e);
          }
        }
        offset=e;
      }else{
        offset=skipWire(bytes,wire,afterTag,end);
      }
    }
    return {createdMs,usage,genIndex,sourceSession};
  }catch{
    return null;
  }
}

function isForeignStep(sessionId,sourceSession){
  if(!sourceSession||!UUID_RE.test(sourceSession))return false;
  if(!UUID_RE.test(sessionId))return true;
  return sourceSession.toLowerCase()!==sessionId.toLowerCase();
}

// Multi-model modes & worker aliases (adapted from CC Switch session_usage_agy.rs & native_models.rs).
function orchestratorMode(model){
  const id=modelIdOf(String(model??'').trim()).toLowerCase();
  if(id==='orchestrator-carbon'||id==='gemini-pro-orchestrator')return 'carbon';
  if(id==='orchestrator-argon'||id==='gemini-pro-orchestrator-argon'||id==='gemini-pro-orchestrator-g1-pro')return 'argon';
  if(id==='orchestrator-neon'||id==='gemini-pro-orchestrator-neon')return 'neon';
  return null;
}

function isOrchestrator(model){
  return orchestratorMode(model)!==null;
}

function isOrchestratorWorker(model){
  return modelIdOf(String(model??'').trim()).toLowerCase()==='gemini-flash-worker-agy';
}

function isUnresolvedWorkerTarget(model){
  const id=modelIdOf(String(model??'').trim()).toLowerCase();
  return !id||id==='unknown'||isOrchestrator(id)||isOrchestratorWorker(id)||id==='gemini-flash';
}

function parseGenModelFields(rawBytes){
  if(!rawBytes||!rawBytes.length)return null;
  const bytes=Buffer.isBuffer(rawBytes)?rawBytes:Buffer.from(rawBytes.buffer,rawBytes.byteOffset,rawBytes.byteLength);
  try{
    let offset=0;
    const end=bytes.length;
    let base='',tiered='';
    while(offset<end){
      const [tag,afterTag]=readVarint(bytes,offset,end);
      const field=Number(tag>>3n),wire=Number(tag&7n);
      if(!field)return null;
      if(field===1&&wire===2){
        const [len,cs]=readVarint(bytes,afterTag,end);
        const ce=cs+Number(len);if(ce>end)return null;
        let co=cs;
        while(co<ce){
          const [ctag,cafter]=readVarint(bytes,co,ce);
          const cf=Number(ctag>>3n),cw=Number(ctag&7n);
          if(!cf)return null;
          if((cf===19||cf===21)&&cw===2){
            const [slen,ss]=readVarint(bytes,cafter,ce);
            const se=ss+Number(slen);if(se>ce)return null;
            if(slen<=256n){
              const text=bytes.toString('utf8',ss,se).trim();
              if(cf===19)base=text;else tiered=text;
            }
            co=se;
          }else{
            co=skipWire(bytes,cw,cafter,ce);
          }
        }
        offset=ce;
      }else{
        offset=skipWire(bytes,wire,afterTag,end);
      }
    }
    const orchResolved=resolveAgyAlias(base);
    // Keep concrete field-21 tiered ID (no spaces) when present; when field 21 is a
    // human display name like "Gemini Neon (XHigh)" (which can omit the version number),
    // prefer field 19 (e.g. "gemini-4-neon-control" -> "gemini-4-neon") over it.
    let keptTiered=tiered;
    if(keptTiered){
      const tid=modelIdOf(keptTiered).toLowerCase();
      if(orchResolved&&(isOrchestrator(tid)||tid==='gemini-flash'||tid==='gemini-flash-worker-agy')){
        keptTiered='';
      }else if(keptTiered.includes(' ')&&base&&base.toLowerCase()!=='unknown'){
        keptTiered='';
      }
    }
    const chosen=[keptTiered,orchResolved,base].find(v=>v&&v.toLowerCase()!=='unknown')??null;
    return {chosen,base,tiered};
  }catch{
    return null;
  }
}

// Strip CC Switch stack prefix ("ccs-<key>--<model>") if ever present in transcript models.
function stripStackPrefix(model){
  const m=String(model??'').match(/^ccs-[a-z0-9_-]+--(.+)$/i);
  return m?m[1]:model;
}

function resolveAgyDisplayAndId(rawModel,displayHint=''){
  const cleanedRaw=stripStackPrefix(String(rawModel??'').trim());
  const asId=modelIdOf(cleanedRaw);
  const aliased=resolveAgyAlias(asId)||asId;
  const canonical=canonicalizeModel(aliased,displayHint);
  // If displayHint was missing or generic (e.g. "Gemini Neon" vs "gemini-4-neon"), format nicely.
  const displayName=canonical.displayName===canonical.modelId
    ?formatModelDisplayName(canonical.modelId)
    :canonical.displayName;
  return {modelId:canonical.modelId,displayName};
}

// Zero-copy protobuf scanner for gen_metadata.data: reads only stepIndices,
// chatModel.usage and model identifiers; skips prompt/message blobs in O(1).
export function parseGenMetadataBlob(rawBytes){
  if(!rawBytes||!rawBytes.length)return null;
  const bytes=Buffer.isBuffer(rawBytes)?rawBytes:Buffer.from(rawBytes.buffer,rawBytes.byteOffset,rawBytes.byteLength);
  try{
    let offset=0;
    const end=bytes.length;
    const stepIndices=[];
    let usage=null,chatModelEnum=null,responseModel='',modelDisplayName='';
    while(offset<end){
      const [tag,afterTag]=readVarint(bytes,offset,end);
      const field=Number(tag>>3n),wire=Number(tag&7n);
      if(!field)return null;
      if(field===2&&wire===2){
        const [len,s]=readVarint(bytes,afterTag,end);
        const e=s+Number(len);if(e>end)return null;
        let p=s;
        while(p<e){
          const [idx,np]=readVarint(bytes,p,e);p=np;
          const n=safeCounter(idx);if(n!==null)stepIndices.push(n);
        }
        offset=e;
      }else if(field===2&&wire===0){
        const [val,next]=readVarint(bytes,afterTag,end);offset=next;
        const n=safeCounter(val);if(n!==null)stepIndices.push(n);
      }else if(field===1&&wire===2){
        const [len,cs]=readVarint(bytes,afterTag,end);
        const ce=cs+Number(len);if(ce>end)return null;
        let co=cs;
        while(co<ce){
          const [ctag,cafter]=readVarint(bytes,co,ce);
          const cf=Number(ctag>>3n),cw=Number(ctag&7n);
          if(!cf)return null;
          if(cf===3&&cw===0){
            const [val,next]=readVarint(bytes,cafter,ce);co=next;
            chatModelEnum=safeCounter(val);
          }else if(cf===4&&cw===2){
            const [ulen,us]=readVarint(bytes,cafter,ce);
            const ue=us+Number(ulen);if(ue>ce)return null;
            usage=parseUsageSubmessage(bytes,us,ue);
            co=ue;
          }else if((cf===19||cf===21)&&cw===2){
            const [slen,ss]=readVarint(bytes,cafter,ce);
            const se=ss+Number(slen);if(se>ce)return null;
            if(slen<=256n){
              const text=bytes.toString('utf8',ss,se);
              if(cf===19)responseModel=text;else modelDisplayName=text;
            }
            co=se;
          }else{
            co=skipWire(bytes,cw,cafter,ce);
          }
        }
        offset=ce;
      }else{
        offset=skipWire(bytes,wire,afterTag,end);
      }
    }
    if(!usage)return null;
    const totalTokens=usage.inputTokens+usage.cacheReadTokens+usage.cacheWriteTokens+usage.outputTokens;
    if(totalTokens<=0)return null;
    const effectiveResponse=resolveAgyAlias(responseModel)||responseModel;
    const {modelId,displayName}=canonicalizeModel(effectiveResponse,modelDisplayName,usage.modelEnum??chatModelEnum);
    return {
      stepIndices,
      modelId,
      displayName,
      inputTokens:usage.inputTokens,
      cacheReadTokens:usage.cacheReadTokens,
      cacheWriteTokens:usage.cacheWriteTokens,
      outputTokens:usage.outputTokens,
      responseOutputTokens:usage.responseOutputTokens,
      thinkingOutputTokens:usage.thinkingOutputTokens
    };
  }catch{
    return null;
  }
}

export function parseRpcGenRecord(record){
  const chat=record?.chatModel;
  const usage=chat?.usage;
  if(!usage||typeof usage!=='object')return null;
  const inputTokens=safeCounter(usage.inputTokens??usage.promptTokens??0)??0;
  const cacheReadTokens=safeCounter(usage.cacheReadTokens??usage.cachedInputTokens??usage.cacheReadInputTokens??0)??0;
  const cacheWriteTokens=safeCounter(usage.cacheWriteTokens??usage.cacheCreationTokens??usage.cacheCreationInputTokens??0)??0;
  const responseOutputTokens=safeCounter(usage.responseOutputTokens??0)??0;
  const thinkingOutputTokens=safeCounter(usage.thinkingOutputTokens??0)??0;
  const rawOutput=usage.outputTokens!==undefined?safeCounter(usage.outputTokens):null;
  const outputTokens=rawOutput!==null?rawOutput:(responseOutputTokens+thinkingOutputTokens);
  const totalTokens=inputTokens+cacheReadTokens+cacheWriteTokens+outputTokens;
  if(totalTokens<=0)return null;
  const stepIndices=Array.isArray(record.stepIndices)?record.stepIndices.map(safeCounter).filter(x=>x!==null):[];
  const effectiveResponse=resolveAgyAlias(chat.responseModel)||chat.responseModel;
  const {modelId,displayName}=canonicalizeModel(effectiveResponse,chat.modelDisplayName,usage.model??chat.model);
  return {
    stepIndices,
    modelId,
    displayName,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    responseOutputTokens,
    thinkingOutputTokens
  };
}

function encodeSqlitePath(filePath){
  return filePath.replace(/%/g,'%25').replace(/\?/g,'%3F').replace(/#/g,'%23');
}

function safeStat(filePath){
  try{return fs.statSync(filePath);}catch{return null;}
}

// Open strictly read-only without ever creating -shm or -wal files on idle DBs,
// and NEVER pass immutable=1 when a non-empty -wal exists (which would drop live rows).
// Adapted from CC Switch session_manager/providers/agy.rs open_db().
export function openReadOnlySqlite(realFilePath){
  const walStat=safeStat(realFilePath+'-wal');
  const hasNonEmptyWal=Boolean(walStat&&walStat.size>0);
  if(hasNonEmptyWal){
    const uri=`file:${encodeSqlitePath(realFilePath)}?mode=ro`;
    const db=new DatabaseSync(uri,{readOnly:true});
    try{db.exec('PRAGMA busy_timeout=0');}catch{}
    return db;
  }
  const uri=`file:${encodeSqlitePath(realFilePath)}?mode=ro&immutable=1`;
  return new DatabaseSync(uri,{readOnly:true});
}

function isSchemaGapError(err){
  const msg=String(err?.message??err??'').toLowerCase();
  return msg.includes('no such table')||msg.includes('no such column');
}

function queryStepTimesOnDb(db,indices){
  const result=new Map();
  const unique=[...new Set(indices.filter(x=>Number.isSafeInteger(x)&&x>=0))];
  if(!unique.length)return result;
  for(let start=0;start<unique.length;start+=500){
    const chunk=unique.slice(start,start+500);
    const query=`SELECT idx, metadata FROM steps WHERE idx IN (${chunk.join(',')}) AND metadata IS NOT NULL AND length(metadata) <= 65536`;
    const rows=db.prepare(query).all();
    for(const row of rows){
      if(!Number.isSafeInteger(row.idx)||!row.metadata)continue;
      const buf=Buffer.isBuffer(row.metadata)?row.metadata:Buffer.from(row.metadata.buffer,row.metadata.byteOffset,row.metadata.byteLength);
      const meta=stepMetadata(buf);
      const ts=meta?.generatedAt??meta?.completedAt??meta?.createdAt;
      if(Number.isFinite(ts))result.set(row.idx,ts);
    }
  }
  return result;
}

export function resolveSafeDbPath(rootDir,id){
  if(!UUID_RE.test(id))return null;
  try{
    const base=fs.realpathSync(rootDir);
    const file=fs.realpathSync(path.join(base,id+'.db'));
    if(!file.startsWith(base+path.sep))return null;
    return file;
  }catch{
    return null;
  }
}

export function readStepTimesFromConversationDb(rootDir,id,indices){
  const file=resolveSafeDbPath(rootDir,id);
  if(!file)return new Map();
  let db;
  try{
    db=openReadOnlySqlite(file);
    return queryStepTimesOnDb(db,indices);
  }catch{
    return new Map();
  }finally{
    try{db?.close();}catch{}
  }
}

export function readConversationDbIncremental(realFilePath,fromGenIdx=0,{needStepTimes=true}={}){
  let db;
  try{
    db=openReadOnlySqlite(realFilePath);
    const maxRow=db.prepare('SELECT MAX(idx) AS maxIdx FROM gen_metadata').get();
    const maxIdx=safeCounter(maxRow?.maxIdx);
    if(maxIdx===null)return {reset:false,nextGenIdx:0,records:[],stepTimes:new Map()};
    const reset=fromGenIdx>0&&maxIdx<fromGenIdx-1;
    const effectiveFrom=reset?0:fromGenIdx;
    if(effectiveFrom>maxIdx)return {reset:false,nextGenIdx:maxIdx+1,records:[],stepTimes:new Map()};
    const stmt=db.prepare('SELECT idx, data FROM gen_metadata WHERE idx >= ? ORDER BY idx');
    const records=[];
    const stepIndices=[];
    let lastIdx=effectiveFrom-1;
    for(const row of stmt.iterate(effectiveFrom)){
      const idx=safeCounter(row.idx);
      if(idx!==null&&idx>lastIdx)lastIdx=idx;
      if(!row.data)continue;
      const parsed=parseGenMetadataBlob(row.data);
      if(!parsed)continue;
      records.push(parsed);
      if(needStepTimes){
        for(const s of parsed.stepIndices)stepIndices.push(s);
      }
    }
    const stepTimes=needStepTimes&&stepIndices.length?queryStepTimesOnDb(db,stepIndices):new Map();
    return {reset,nextGenIdx:Math.max(effectiveFrom,lastIdx+1),records,stepTimes};
  }finally{
    try{db?.close();}catch{}
  }
}

// Parse `Model Selection` change events from Antigravity USER_INPUT lines
// (exact port of CC Switch session_manager/providers/agy.rs model_from_settings_change).
function modelChangeLine(line){
  const trimmed=line.trim();
  const withoutUser=trimmed.startsWith('The user ')?trimmed.slice('The user '.length):trimmed;
  const prefix='changed setting `Model Selection` from ';
  if(!withoutUser.startsWith(prefix))return null;
  const rest=withoutUser.slice(prefix.length);
  const toIdx=rest.indexOf(' to ');
  if(toIdx<0)return null;
  const tail=rest.slice(toIdx+4);
  const sentence=tail.split('. ')[0].trim().replace(/\.+$/,'').trim();
  if(!sentence||sentence.toLowerCase()==='none')return null;
  return sentence;
}

export function modelFromSettingsChange(content){
  if(typeof content!=='string'||!content.includes('Model Selection'))return null;
  let rest=content.trimStart();
  if(!rest.startsWith('<')){
    const firstLine=rest.split('\n')[0]??'';
    return modelChangeLine(firstLine);
  }
  let model=null;
  while(rest.startsWith('<')){
    const close=rest.indexOf('>');
    if(close<0)break;
    const tag=rest.slice(1,close);
    const bodyStart=close+1;
    const endTag=`</${tag}>`;
    const endIdx=rest.indexOf(endTag,bodyStart);
    if(endIdx<0)break;
    const body=rest.slice(bodyStart,endIdx);
    if(tag==='USER_SETTINGS_CHANGE'){
      const lines=body.split('\n');
      for(let i=lines.length-1;i>=0;i--){
        const found=modelChangeLine(lines[i]);
        if(found){model=found;break;}
      }
    }
    rest=rest.slice(endIdx+endTag.length).trimStart();
  }
  return model;
}

function knownModel(row){
  const m=typeof row?.model==='string'?row.model.trim():'';
  return m&&m.toLowerCase()!=='unknown'?m:null;
}

function isDoneResponse(row){
  return row?.type==='PLANNER_RESPONSE'&&row?.status==='DONE';
}

function rowTokens(row){
  return [
    safeCounter(row?.input_tokens??0)??0,
    safeCounter(row?.output_tokens??0)??0,
    safeCounter(row?.cache_read_tokens??0)??0,
    safeCounter(row?.cache_write_tokens??0)??0
  ];
}

function parseTimestampMs(val){
  if(typeof val==='number'&&Number.isFinite(val))return val>1e12?val:val*1000;
  if(typeof val==='string'&&val.trim()){
    const parsed=Date.parse(val);
    if(Number.isFinite(parsed))return parsed;
  }
  return null;
}

const PLANNER_NEEDLE=Buffer.from('"PLANNER_RESPONSE"');
const MODEL_SEL_NEEDLE=Buffer.from('Model Selection');
const STEP_INDEX_PREFIX_RE=/"step_index"\s*:\s*(\d+)/;
const TRANSCRIPT_CHUNK_BYTES=256*1024;
const MAX_TRANSCRIPT_LINE_BYTES=16*1024*1024;

// Parse only tag 20 (GenerationReference) from steps.metadata when usage/timestamp aren't needed.
function parseStepGenRefOnly(rawBytes){
  if(!rawBytes||!rawBytes.length)return null;
  const bytes=Buffer.isBuffer(rawBytes)?rawBytes:Buffer.from(rawBytes.buffer,rawBytes.byteOffset,rawBytes.byteLength);
  try{
    let offset=0;
    const end=bytes.length;
    while(offset<end){
      const [tag,afterTag]=readVarint(bytes,offset,end);
      const field=Number(tag>>3n),wire=Number(tag&7n);
      if(!field)return null;
      if(field===20&&wire===2){
        const [len,s]=readVarint(bytes,afterTag,end);
        const e=s+Number(len);if(e>end)return null;
        let genIndex=0,sourceSession='';
        let p=s;
        while(p<e){
          const [gt,ga]=readVarint(bytes,p,e);
          const gf=Number(gt>>3n),gw=Number(gt&7n);
          if(!gf)return null;
          if(gf===3&&gw===0){
            const [val,next]=readVarint(bytes,ga,e);p=next;
            const n=safeCounter(val);
            if(n!==null)genIndex=n;
          }else if(gf===4&&gw===2){
            const [slen,ss]=readVarint(bytes,ga,e);
            const se=ss+Number(slen);if(se>e)return null;
            if(slen<=128n)sourceSession=bytes.toString('utf8',ss,se).trim();
            p=se;
          }else{
            p=skipWire(bytes,gw,ga,e);
          }
        }
        return {genIndex,sourceSession};
      }
      offset=skipWire(bytes,wire,afterTag,end);
    }
    return null;
  }catch{
    return null;
  }
}

// Stream brain/<id>/.system_generated/logs/transcript_full.jsonl in 256 KB chunks,
// pre-filtering raw Buffer lines for PLANNER_RESPONSE or Model Selection before UTF-8 decode/JSON.parse,
// while still evicting any step_index overwritten by a later non-response line (exact spanned_records semantics).
export function parseTranscriptFile(filePath){
  const byStep=new Map();
  let maxStepIdx=-1;
  const processLine=lineBuf=>{
    if(lineBuf.length<10)return;
    if(lineBuf.indexOf(PLANNER_NEEDLE)<0&&lineBuf.indexOf(MODEL_SEL_NEEDLE)<0){
      // Avoid full JSON.parse on giant tool-output lines while preserving exact latest-line-wins eviction.
      const head=lineBuf.subarray(0,Math.min(lineBuf.length,96)).toString('utf8');
      const m=head.match(STEP_INDEX_PREFIX_RE);
      if(m){
        const idx=Number(m[1]);
        if(Number.isSafeInteger(idx)){
          if(idx>maxStepIdx)maxStepIdx=idx;
          if(byStep.has(idx))byStep.delete(idx);
        }
      }
      return;
    }
    let obj;
    try{obj=JSON.parse(lineBuf.toString('utf8'));}catch{return;}
    const idx=safeCounter(obj?.step_index);
    if(idx!==null){
      if(idx>maxStepIdx)maxStepIdx=idx;
      byStep.set(idx,obj);
    }
  };

  let fd=null;
  try{
    fd=fs.openSync(filePath,'r');
    const chunk=Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
    let pos=0,carry=Buffer.alloc(0),oversized=false;
    for(;;){
      const n=fs.readSync(fd,chunk,0,TRANSCRIPT_CHUNK_BYTES,pos);
      if(n<=0)break;
      pos+=n;
      let start=0;
      for(;;){
        const nl=chunk.indexOf(10,start);
        if(nl<0||nl>=n)break;
        const part=chunk.subarray(start,nl);
        if(!oversized){
          if(carry.length===0){
            processLine(part);
          }else if(carry.length+part.length<=MAX_TRANSCRIPT_LINE_BYTES){
            processLine(Buffer.concat([carry,part]));
          }
        }
        carry=Buffer.alloc(0);
        oversized=false;
        start=nl+1;
      }
      if(start<n&&!oversized){
        const rem=chunk.subarray(start,n);
        if(carry.length+rem.length>MAX_TRANSCRIPT_LINE_BYTES){
          carry=Buffer.alloc(0);
          oversized=true;
        }else{
          carry=carry.length?Buffer.concat([carry,rem]):Buffer.from(rem);
        }
      }
    }
    if(carry.length>0&&!oversized)processLine(carry);
  }finally{
    if(fd!==null){try{fs.closeSync(fd);}catch{}}
  }
  const ordered=[...byStep.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v);
  ordered.maxStepIndex=maxStepIdx;
  return ordered;
}

// Inspect companion conversations/<id>.db using primary-key lookups (avoiding full table scans
// over thousands of copied parent steps in forked /btw DBs):
//   1) `WHERE idx IN (...)`: check source_session (foreign fork steps), resolve Orchestrator/missing models,
//      and recover zero-token exported steps
//   2) `WHERE idx > maxTranscriptIdx`: recover any trailing completed steps not yet flushed to transcript
//      (or full scan when maxTranscriptIdx < 0, e.g. DB-only sessions without transcript_full.jsonl)
function inspectCompanionNativeDb(dbPath,sessionId,responseStepIndices,stepsNeedingModel,countedStepSet,maxTranscriptIdx=-1){
  let db;
  try{
    const beforeDb=safeStat(dbPath);
    const beforeWal=safeStat(dbPath+'-wal');
    db=openReadOnlySqlite(dbPath);
    const foreignSteps=new Set();
    const nativeModelByStep=new Map();
    const recoveredSteps=[];
    let hasStepSchema=true;

    let genStmt=null;
    try{
      genStmt=db.prepare('SELECT data FROM gen_metadata WHERE idx = ?');
    }catch(err){
      if(!isSchemaGapError(err))throw err;
    }

    const genModelCache=new Map();
    const lookupGenModel=genIdx=>{
      if(!genStmt||genIdx===null)return null;
      if(genModelCache.has(genIdx))return genModelCache.get(genIdx);
      const row=genStmt.get(genIdx);
      const parsed=row?.data?parseGenModelFields(row.data):null;
      const model=parsed?.chosen??null;
      genModelCache.set(genIdx,model);
      return model;
    };

    const needModelSet=new Set(stepsNeedingModel);
    const seenIdx=new Set();

    const handleStepRow=(row,inResponses)=>{
      const stepIdx=safeCounter(row.idx);
      if(stepIdx===null||!row.metadata||seenIdx.has(stepIdx))return;
      seenIdx.add(stepIdx);
      const needRecovery=row.status===3&&!countedStepSet.has(stepIdx);
      if(!inResponses&&!needRecovery)return;

      if(!needRecovery){
        // Fast path: only decode tag 20 (GenerationReference) for source_session & optional genIndex.
        const ref=parseStepGenRefOnly(row.metadata);
        if(!ref)return;
        if(isForeignStep(sessionId,ref.sourceSession)){
          foreignSteps.add(stepIdx);
          return;
        }
        if(needModelSet.has(stepIdx)&&ref.genIndex!==null){
          const model=lookupGenModel(ref.genIndex);
          if(model)nativeModelByStep.set(stepIdx,model);
        }
        return;
      }

      // Full step metadata decode for unexported/zero-token completed steps.
      const meta=parseStepMetadataUsage(row.metadata);
      if(!meta)return;
      if(isForeignStep(sessionId,meta.sourceSession)){
        if(inResponses)foreignSteps.add(stepIdx);
        return;
      }
      if(inResponses&&needModelSet.has(stepIdx)&&meta.genIndex!==null){
        const model=lookupGenModel(meta.genIndex);
        if(model)nativeModelByStep.set(stepIdx,model);
      }
      if(meta.createdMs&&meta.usage){
        const u=meta.usage;
        if(u.inputTokens+u.outputTokens+u.cacheReadTokens+u.cacheWriteTokens>0){
          const model=meta.genIndex!==null?lookupGenModel(meta.genIndex):null;
          recoveredSteps.push({
            stepIndex:stepIdx,
            timestampMs:meta.createdMs,
            inputTokens:u.inputTokens,
            outputTokens:u.outputTokens,
            cacheReadTokens:u.cacheReadTokens,
            cacheWriteTokens:u.cacheWriteTokens,
            responseOutputTokens:u.responseOutputTokens,
            thinkingOutputTokens:u.thinkingOutputTokens,
            model
          });
        }
      }
    };

    // Pass 1: PK IN-list lookup for transcript's PLANNER_RESPONSE steps (O(K log N) instead of full scan).
    if(responseStepIndices.length){
      const uniqueResponses=[...new Set(responseStepIndices.filter(x=>Number.isSafeInteger(x)&&x>=0))];
      for(let start=0;start<uniqueResponses.length;start+=500){
        const chunk=uniqueResponses.slice(start,start+500);
        let stmt;
        try{
          stmt=db.prepare(`SELECT idx, status, metadata FROM steps WHERE idx IN (${chunk.join(',')}) AND step_type = 15`);
        }catch(err){
          if(isSchemaGapError(err)){hasStepSchema=false;break;}
          throw err;
        }
        for(const row of stmt.iterate())handleStepRow(row,true);
      }
    }

    // Pass 2: Trailing PK range scan ONLY when DB has newer steps past transcript (or DB-only when maxTranscriptIdx < 0).
    if(hasStepSchema){
      let maxDbIdx=null;
      try{
        const m=db.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get();
        maxDbIdx=safeCounter(m?.maxIdx);
      }catch(err){
        if(isSchemaGapError(err))hasStepSchema=false;
        else throw err;
      }
      if(hasStepSchema&&maxDbIdx!==null&&maxDbIdx>maxTranscriptIdx){
        let tailStmt=null;
        try{
          tailStmt=maxTranscriptIdx<0
            ?db.prepare('SELECT idx, status, metadata FROM steps WHERE step_type = 15 AND status = 3')
            :db.prepare('SELECT idx, status, metadata FROM steps WHERE idx > ? AND step_type = 15 AND status = 3');
        }catch(err){
          if(isSchemaGapError(err))hasStepSchema=false;
          else throw err;
        }
        if(tailStmt){
          const iter=maxTranscriptIdx<0?tailStmt.iterate():tailStmt.iterate(maxTranscriptIdx);
          for(const row of iter)handleStepRow(row,false);
        }
      }
    }

    const afterDb=safeStat(dbPath);
    const afterWal=safeStat(dbPath+'-wal');
    const stable=
      (beforeDb?.mtimeMs??0)===(afterDb?.mtimeMs??0)&&
      (beforeDb?.size??0)===(afterDb?.size??0)&&
      (beforeWal?.mtimeMs??0)===(afterWal?.mtimeMs??0)&&
      (beforeWal?.size??0)===(afterWal?.size??0);

    return {ok:stable,hasStepSchema,foreignSteps,nativeModelByStep,recoveredSteps};
  }catch{
    return {ok:false,hasStepSchema:false,foreignSteps:new Set(),nativeModelByStep:new Map(),recoveredSteps:[]};
  }finally{
    try{db?.close();}catch{}
  }
}

function emptyTuple(){
  return [0,0,0,0,0,0,0,0,0,0,0];
}

function ensureTuple(value){
  if(Array.isArray(value)&&value.length===TUPLE_LEN)return value.slice();
  return emptyTuple();
}

function updateLabel(labels,modelId,displayName){
  if(!displayName)return;
  const existing=labels[modelId];
  if(!existing||(existing===modelId&&displayName!==modelId)){
    labels[modelId]=displayName;
  }
}

function mergeRecordIntoDays(daysMap,labels,record,dayKey){
  if(!dayKey)return;
  updateLabel(labels,record.modelId,record.displayName);
  if(!daysMap[dayKey])daysMap[dayKey]={};
  const day=daysMap[dayKey];
  const t=day[record.modelId]?ensureTuple(day[record.modelId]):emptyTuple();
  t[0]+=record.inputTokens;
  t[1]+=record.cacheReadTokens;
  t[2]+=record.cacheWriteTokens;
  t[3]+=record.outputTokens;
  t[4]+=record.responseOutputTokens;
  t[5]+=record.thinkingOutputTokens;
  if(record.inputTokens+record.cacheReadTokens+record.cacheWriteTokens>ABOVE_200K_THRESHOLD){
    t[6]+=record.inputTokens;
    t[7]+=record.cacheReadTokens;
    t[8]+=record.cacheWriteTokens;
    t[9]+=record.outputTokens;
  }
  t[10]+=1;
  day[record.modelId]=t;
}

function resolveRecordDayKey(record,stepTimes,fallbackMs){
  let latest=null;
  if(stepTimes&&record.stepIndices.length){
    for(const idx of record.stepIndices){
      const ts=stepTimes.get(idx);
      if(Number.isFinite(ts)&&(latest===null||ts>latest))latest=ts;
    }
  }
  const ts=latest??fallbackMs;
  return Number.isFinite(ts)?localDateKey(ts):null;
}

function buildPeriodSummary(conversations,labels,dayKeySet,pricingModels){
  const merged=new Map();
  for(const conv of Object.values(conversations)){
    if(!conv?.d||typeof conv.d!=='object')continue;
    for(const [dayKey,models] of Object.entries(conv.d)){
      if(!dayKeySet.has(dayKey)||!models||typeof models!=='object')continue;
      for(const [modelId,rawTuple] of Object.entries(models)){
        if(!Array.isArray(rawTuple)||rawTuple.length<TUPLE_LEN)continue;
        let acc=merged.get(modelId);
        if(!acc){acc=emptyTuple();merged.set(modelId,acc);}
        for(let i=0;i<TUPLE_LEN;i++)acc[i]+=Number(rawTuple[i]??0);
      }
    }
  }

  let totalTokens=0,inputTokens=0,cacheReadTokens=0,cacheWriteTokens=0,outputTokens=0,responseOutputTokens=0,thinkingOutputTokens=0,calls=0;
  let knownCostSum=0,pricedModelCount=0,hasUnknownPrice=false;
  const rows=[];

  for(const [modelId,t] of merged.entries()){
    const modelTotal=t[0]+t[1]+t[2]+t[3];
    if(modelTotal<=0)continue;
    const displayName=labels[modelId]||formatModelDisplayName(modelId);
    const match=lookupModelPrice(pricingModels,modelId,displayName);
    const {priceKnown,estimatedCostUsd}=computeTokenCost({
      inputTokens:t[0],cacheReadTokens:t[1],cacheWriteTokens:t[2],outputTokens:t[3],
      input200k:t[6],cacheRead200k:t[7],cacheWrite200k:t[8],output200k:t[9]
    },match?.price??null);
    if(priceKnown&&estimatedCostUsd!==null){
      knownCostSum+=estimatedCostUsd;
      pricedModelCount++;
    }else{
      hasUnknownPrice=true;
    }
    totalTokens+=modelTotal;
    inputTokens+=t[0];
    cacheReadTokens+=t[1];
    cacheWriteTokens+=t[2];
    outputTokens+=t[3];
    responseOutputTokens+=t[4];
    thinkingOutputTokens+=t[5];
    calls+=t[10];
    rows.push({
      modelId,
      displayName,
      totalTokens:modelTotal,
      inputTokens:t[0],
      cacheReadTokens:t[1],
      cacheWriteTokens:t[2],
      outputTokens:t[3],
      responseOutputTokens:t[4],
      thinkingOutputTokens:t[5],
      calls:t[10],
      priceKnown,
      estimatedCostUsd
    });
  }

  rows.sort((a,b)=>b.totalTokens-a.totalTokens||b.calls-a.calls||a.modelId.localeCompare(b.modelId));
  const estimatedCostUsd=totalTokens===0?0:(pricedModelCount>0?Number(knownCostSum.toFixed(6)):null);

  return {
    totalTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    responseOutputTokens,
    thinkingOutputTokens,
    calls,
    estimatedCostUsd,
    hasUnknownPrice,
    topModels:rows.slice(0,3),
    models:rows
  };
}

function pruneConversations(conversations,keepKeys,cutoffMs){
  const pruned={};
  let changed=false;
  for(const [id,entry] of Object.entries(conversations)){
    if(!entry||typeof entry!=='object'){changed=true;continue;}
    const nextDays={};
    let hasDay=false;
    for(const [dayKey,models] of Object.entries(entry.d??{})){
      if(keepKeys.has(dayKey)){nextDays[dayKey]=models;hasDay=true;}
      else changed=true;
    }
    if(hasDay||(Number.isFinite(entry.lm)&&entry.lm>=cutoffMs)){
      pruned[id]={...entry,d:nextDays};
    }else{
      changed=true;
    }
  }
  return {pruned,changed};
}

function sortedSubdirs(dir){
  let entries;
  try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{return [];}
  return entries.filter(e=>e.isDirectory()).map(e=>path.join(dir,e.name)).sort();
}

// Multi-root Antigravity session discovery adapted from CC Switch session_manager/providers/agy.rs:
// covers CLI, Desktop (including /btw side questions & subagents), IDE, ACP, Orca, T3 Code, and CC Switch profiles.
export function defaultAgyRoots(homeDir=os.homedir()){
  const roots=[];
  const appSupport=process.platform==='darwin'
    ?path.join(homeDir,'Library','Application Support')
    :path.join(homeDir,'.config');

  // 1) Orca per-chat slots take priority if present (resumed chats move into slots).
  for(const orcaParent of [path.join(appSupport,'orca','agy-sessions'),path.join(homeDir,'.gemini','sessions')]){
    for(const slot of sortedSubdirs(orcaParent)){
      if(HEX32_RE.test(path.basename(slot))){
        roots.push({baseDir:slot,brainDir:path.join(slot,'brain'),convDir:path.join(slot,'conversations'),src:'o'});
      }
    }
  }

  // 2) Core Antigravity roots: CLI, Desktop, IDE, ACP.
  const core=[
    ['antigravity-cli','c'],
    ['antigravity','d'],
    ['antigravity-ide','i'],
    ['antigravity-acp','a']
  ];
  for(const [name,src] of core){
    const baseDir=path.join(homeDir,'.gemini',name);
    roots.push({baseDir,brainDir:path.join(baseDir,'brain'),convDir:path.join(baseDir,'conversations'),src});
  }

  // 3) CC Switch private API-key profiles.
  for(const profileDir of sortedSubdirs(path.join(homeDir,'.cc-switch','agy'))){
    const baseDir=path.join(profileDir,'antigravity-cli');
    roots.push({baseDir,brainDir:path.join(baseDir,'brain'),convDir:path.join(baseDir,'conversations'),src:'p'});
  }

  // 4) T3 Code ACP instances.
  const t3Homes=[];
  const envT3=String(process.env.T3CODE_HOME??'').trim();
  if(envT3)t3Homes.push(envT3);
  t3Homes.push(path.join(homeDir,'.t3'));
  for(const t3Home of new Set(t3Homes)){
    for(const stateDir of ['userdata','dev']){
      const instances=path.join(t3Home,stateDir,'providers','antigravity');
      for(const inst of sortedSubdirs(instances)){
        const baseDir=path.join(inst,'antigravity-acp');
        roots.push({baseDir,brainDir:path.join(baseDir,'brain'),convDir:path.join(baseDir,'conversations'),src:'t'});
      }
    }
  }
  return roots;
}

function normalizeRootSpec(spec){
  if(typeof spec==='string'){
    return {baseDir:spec,brainDir:path.join(spec,'brain'),convDir:path.join(spec,'conversations'),src:'d'};
  }
  return {
    baseDir:spec.baseDir??null,
    brainDir:spec.brainDir??(spec.baseDir?path.join(spec.baseDir,'brain'):null),
    convDir:spec.convDir??(spec.baseDir?path.join(spec.baseDir,'conversations'):null),
    src:spec.src??'d'
  };
}

function buildRootSpecs({agyRoots,desktopRoot,cliRoot}){
  if(Array.isArray(agyRoots)){
    return agyRoots.map(normalizeRootSpec);
  }
  const isCustomDesktop=desktopRoot!==DEFAULT_DESKTOP_CONV_ROOT;
  const isCustomCli=cliRoot!==DEFAULT_CLI_CONV_ROOT;
  if(isCustomDesktop||isCustomCli){
    const specs=[];
    const addLegacy=(convDir,src)=>{
      if(!convDir)return;
      const baseDir=path.basename(convDir)==='conversations'?path.dirname(convDir):null;
      const brainDir=baseDir?path.join(baseDir,'brain'):null;
      specs.push({baseDir,brainDir,convDir,src});
    };
    addLegacy(cliRoot,'c');
    addLegacy(desktopRoot,'d');
    return specs;
  }
  return defaultAgyRoots();
}

function resolveContainedFile(baseDir,candidatePath){
  try{
    const realBase=fs.realpathSync(baseDir);
    const realFile=fs.realpathSync(candidatePath);
    if(!realFile.startsWith(realBase+path.sep))return null;
    return realFile;
  }catch{
    return null;
  }
}

function buildSessionEntry({id,transcriptPath,dbPath,src}){
  const tfStat=transcriptPath?safeStat(transcriptPath):null;
  const dbStat=dbPath?safeStat(dbPath):null;
  const walStat=dbPath?safeStat(dbPath+'-wal'):null;
  const tfMtime=tfStat?.mtimeMs??0;
  const tfSize=tfStat?.size??0;
  const dbMtime=dbStat?.mtimeMs??0;
  const dbSize=dbStat?.size??0;
  const walMtime=walStat?.mtimeMs??0;
  const walSize=walStat?.size??0;
  const effectiveMtime=Math.max(tfMtime,dbMtime,walMtime);
  const fp=`${Math.trunc(tfMtime)}:${tfSize}:${Math.trunc(dbMtime)}:${dbSize}:${Math.trunc(walMtime)}:${walSize}`;
  return {id,transcriptPath:tfStat?.isFile()?transcriptPath:null,dbPath:dbStat?.isFile()?dbPath:null,dbSize,effectiveMtime,fp,src};
}

function discoverAgySessions(rootSpecs){
  const byId=new Map();

  // Fast path: avoid unnecessary realpathSync on every regular file when the root dir is already canonical.
  const resolveEntryFile=(canonicalBase,candidatePath,isSymlink)=>{
    if(!isSymlink)return candidatePath;
    return resolveContainedFile(canonicalBase,candidatePath);
  };

  // Pass 1: transcripts (preferred source, exact CC Switch order).
  for(const spec of rootSpecs){
    if(!spec.brainDir)continue;
    let brainReal;
    try{brainReal=fs.realpathSync(spec.brainDir);}catch{continue;}
    let convReal=null;
    if(spec.convDir){try{convReal=fs.realpathSync(spec.convDir);}catch{}}
    let entries;
    try{entries=fs.readdirSync(brainReal,{withFileTypes:true});}catch{continue;}
    for(const entry of entries){
      if(!entry.isDirectory()&&!entry.isSymbolicLink())continue;
      const id=entry.name;
      if(!SESSION_ID_RE.test(id)||byId.has(id))continue;
      const tfCandidate=path.join(brainReal,id,'.system_generated','logs','transcript_full.jsonl');
      let tfStat;
      try{tfStat=fs.lstatSync(tfCandidate);}catch{continue;}
      const tfReal=resolveEntryFile(brainReal,tfCandidate,entry.isSymbolicLink()||tfStat.isSymbolicLink());
      if(!tfReal)continue;
      let dbReal=null;
      if(convReal){
        const dbCandidate=path.join(convReal,id+'.db');
        let dbLstat;
        try{dbLstat=fs.lstatSync(dbCandidate);}catch{dbLstat=null;}
        if(dbLstat)dbReal=resolveEntryFile(convReal,dbCandidate,dbLstat.isSymbolicLink());
      }
      byId.set(id,buildSessionEntry({id,transcriptPath:tfReal,dbPath:dbReal,src:spec.src}));
    }
  }

  // Pass 2: DB-only sessions (no transcript_full.jsonl present).
  for(const spec of rootSpecs){
    if(!spec.convDir)continue;
    let convReal;
    try{convReal=fs.realpathSync(spec.convDir);}catch{continue;}
    let entries;
    try{entries=fs.readdirSync(convReal,{withFileTypes:true});}catch{continue;}
    for(const entry of entries){
      const name=entry.name;
      if(!name.endsWith('.db'))continue;
      const id=name.slice(0,-3);
      if(!UUID_RE.test(id)||byId.has(id))continue;
      const dbCandidate=path.join(convReal,name);
      const dbReal=resolveEntryFile(convReal,dbCandidate,entry.isSymbolicLink());
      if(!dbReal)continue;
      byId.set(id,buildSessionEntry({id,transcriptPath:null,dbPath:dbReal,src:spec.src}));
    }
  }

  return [...byId.values()];
}

async function fetchRpcRecordsIncremental(id,startOffset,rpc){
  let offset=startOffset;
  const all=[];
  for(let page=0;page<MAX_RPC_PAGES;page++){
    const raw=await rpc('GetCascadeTrajectoryGeneratorMetadata',{cascadeId:id,generatorMetadataOffset:offset,includeMessages:false});
    const batch=(raw?.response??raw)?.generatorMetadata;
    if(!Array.isArray(batch)||batch.length===0)break;
    for(const item of batch)all.push(item);
    offset+=batch.length;
    if(batch.length<RPC_CONTINUE_THRESHOLD)break;
  }
  return {rawRecords:all,nextGenIdx:offset};
}

export function loadSavedUsageStats(dataDir){
  if(!dataDir)return null;
  const summary=readJson(path.join(dataDir,USAGE_STATS_FILENAME));
  if(!summary||typeof summary!=='object'||!summary.today||!summary.last7Days)return null;
  return summary;
}

function loadUsageCache(dataDir){
  if(!dataDir)return {version:0,windowDays:0,conversations:{},labels:{}};
  const parsed=readJson(path.join(dataDir,USAGE_CACHE_FILENAME));
  if(!parsed||typeof parsed!=='object')return {version:0,windowDays:0,conversations:{},labels:{}};
  const version=Number.isSafeInteger(parsed.version)?parsed.version:1;
  const windowDays=Number.isSafeInteger(parsed.windowDays)?parsed.windowDays:7;
  const labels=version>=USAGE_CACHE_VERSION&&parsed.labels&&typeof parsed.labels==='object'?parsed.labels:{};
  // Upgrading cache version (e.g. v1->v2 30d window or v2->v3 transcript+fork dedup)
  // triggers a clean one-time backfill scan.
  const conversations=(version>=USAGE_CACHE_VERSION&&windowDays>=USAGE_WINDOW_DAYS&&parsed.conversations&&typeof parsed.conversations==='object')
    ?parsed.conversations
    :{};
  return {version,windowDays,conversations,labels};
}

function processTranscriptSession(session,keepKeys,labels){
  const rows=parseTranscriptFile(session.transcriptPath);
  // Track USER_INPUT `Model Selection` changes in step_index order.
  let currentModel=null;
  const modelByStep=new Map();
  const responses=new Set();
  const countedSteps=new Set();
  const responseRows=[];
  let maxTranscriptIdx=Number.isSafeInteger(rows.maxStepIndex)?rows.maxStepIndex:-1;

  for(const row of rows){
    const step=safeCounter(row?.step_index);
    if(step===null)continue;
    if(step>maxTranscriptIdx)maxTranscriptIdx=step;
    if(row.type==='USER_INPUT'){
      const changed=modelFromSettingsChange(row.content);
      if(changed)currentModel=changed;
      countedSteps.add(step);
    }else if(row.type==='PLANNER_RESPONSE'){
      if(currentModel&&!modelByStep.has(step))modelByStep.set(step,currentModel);
      if(isDoneResponse(row)){
        responses.add(step);
        responseRows.push({step,row});
        const tok=rowTokens(row);
        if(tok[0]+tok[1]+tok[2]+tok[3]>0)countedSteps.add(step);
      }else{
        countedSteps.add(step);
      }
    }else{
      countedSteps.add(step);
    }
  }

  const stepsNeedingModel=[];
  for(const {step,row} of responseRows){
    const selected=knownModel(row)??modelByStep.get(step)??null;
    if(!selected||isOrchestrator(selected)||isOrchestratorWorker(selected)){
      stepsNeedingModel.push(step);
    }
  }

  let dbOpened=false;
  let nativeOk=true;
  let foreignSteps=new Set();
  let nativeModelByStep=new Map();
  let recoveredSteps=[];

  if(session.dbPath){
    const res=inspectCompanionNativeDb(
      session.dbPath,
      session.id,
      [...responses],
      stepsNeedingModel,
      countedSteps,
      maxTranscriptIdx
    );
    dbOpened=true;
    nativeOk=res.ok;
    foreignSteps=res.foreignSteps;
    nativeModelByStep=res.nativeModelByStep;
    recoveredSteps=res.recoveredSteps;
  }

  const recoveredByStep=new Map(recoveredSteps.map(s=>[s.stepIndex,s]));
  const days={};
  let count=0;

  for(const {step,row} of responseRows){
    if(foreignSteps.has(step))continue;
    let [inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens]=rowTokens(row);
    let responseOutputTokens=outputTokens,thinkingOutputTokens=0;
    if(inputTokens+outputTokens+cacheReadTokens+cacheWriteTokens===0){
      const rec=recoveredByStep.get(step);
      if(rec){
        inputTokens=rec.inputTokens;
        outputTokens=rec.outputTokens;
        cacheReadTokens=rec.cacheReadTokens;
        cacheWriteTokens=rec.cacheWriteTokens;
        responseOutputTokens=rec.responseOutputTokens;
        thinkingOutputTokens=rec.thinkingOutputTokens;
      }
    }
    if(inputTokens+outputTokens+cacheReadTokens+cacheWriteTokens<=0)continue;
    const tsMs=parseTimestampMs(row.created_at)??recoveredByStep.get(step)?.timestampMs??session.effectiveMtime;
    const dayKey=localDateKey(tsMs);
    if(!dayKey||!keepKeys.has(dayKey))continue;

    const display=knownModel(row)??modelByStep.get(step)??nativeModelByStep.get(step)??recoveredByStep.get(step)?.model??'unknown';
    const nativeModel=nativeModelByStep.get(step)??null;
    const concreteNativeWorker=nativeModel&&!isUnresolvedWorkerTarget(nativeModel)?nativeModel:null;
    let actual=display;
    if(isOrchestrator(display)){
      actual=nativeModel||resolveAgyAlias(modelIdOf(display))||display;
    }else if(isOrchestratorWorker(display)){
      actual=concreteNativeWorker||'gemini-4-hydrogen';
    }
    const {modelId,displayName}=resolveAgyDisplayAndId(actual);
    mergeRecordIntoDays(days,labels,{
      modelId,displayName,
      inputTokens,cacheReadTokens,cacheWriteTokens,outputTokens,
      responseOutputTokens,thinkingOutputTokens
    },dayKey);
    count++;
  }

  for(const rec of recoveredSteps){
    if(responses.has(rec.stepIndex))continue;
    const dayKey=localDateKey(rec.timestampMs);
    if(!dayKey||!keepKeys.has(dayKey))continue;
    const {modelId,displayName}=resolveAgyDisplayAndId(rec.model??'unknown');
    mergeRecordIntoDays(days,labels,{
      modelId,displayName,
      inputTokens:rec.inputTokens,
      cacheReadTokens:rec.cacheReadTokens,
      cacheWriteTokens:rec.cacheWriteTokens,
      outputTokens:rec.outputTokens,
      responseOutputTokens:rec.responseOutputTokens,
      thinkingOutputTokens:rec.thinkingOutputTokens
    },dayKey);
    count++;
  }

  return {days,count,dbOpened,nativeOk};
}

export async function scanAntigravityUsage({
  dataDir,
  now=Date.now(),
  force=false,
  agyRoots=null,
  desktopRoot=DEFAULT_DESKTOP_CONV_ROOT,
  cliRoot=DEFAULT_CLI_CONV_ROOT,
  listTrajectories=trajectorySummaries,
  rpc=callRPC,
  fetchPricing=ensurePricing,
  fetchImpl=globalThis.fetch,
  readDb=readConversationDbIncremental,
  readStepTimes=readStepTimesFromConversationDb
}={}){
  const savedSummary=loadSavedUsageStats(dataDir);
  const todayKey=localDateKey(now);
  const threeDayKeys=new Set(recentDateKeys(now,3));
  const sevenDayKeys=new Set(recentDateKeys(now,7));
  const thirtyDayKeys=new Set(recentDateKeys(now,USAGE_WINDOW_DAYS));
  const keepKeys=new Set(recentDateKeys(now,USAGE_WINDOW_DAYS+1));
  const cutoffMs=startOfWindowMs(now,USAGE_WINDOW_DAYS);
  const statCutoffMs=cutoffMs-24*60*60*1000;
  const savedCurrentVersion=Boolean(
    savedSummary&&
    Number(savedSummary.version)>=USAGE_CACHE_VERSION&&
    savedSummary.last3Days&&
    savedSummary.last30Days
  );

  if(!force&&savedCurrentVersion&&savedSummary?.updatedAt&&now-savedSummary.updatedAt>=0&&now-savedSummary.updatedAt<USAGE_SCAN_INTERVAL_MS){
    if(savedSummary.todayDate===todayKey){
      return {summary:savedSummary,scanned:false};
    }
    const cache=loadUsageCache(dataDir);
    if(cache.version>=USAGE_CACHE_VERSION&&cache.windowDays>=USAGE_WINDOW_DAYS){
      const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});
      const {pruned}=pruneConversations(cache.conversations,keepKeys,statCutoffMs);
      const updatedSummary={
        ...savedSummary,
        todayDate:todayKey,
        pricingUpdatedAt:pricing.updatedAt,
        pricingSource:pricing.source,
        pricingStale:pricing.stale,
        today:buildPeriodSummary(pruned,cache.labels,new Set([todayKey]),pricing.models),
        last3Days:buildPeriodSummary(pruned,cache.labels,threeDayKeys,pricing.models),
        last7Days:buildPeriodSummary(pruned,cache.labels,sevenDayKeys,pricing.models),
        last30Days:buildPeriodSummary(pruned,cache.labels,thirtyDayKeys,pricing.models)
      };
      return {summary:updatedSummary,scanned:false};
    }
  }

  const loadedCache=loadUsageCache(dataDir);
  const labels={...loadedCache.labels};
  const {pruned:conversations,changed:prunedOnLoad}=pruneConversations(structuredClone(loadedCache.conversations),keepKeys,statCutoffMs);
  let cacheDirty=prunedOnLoad||loadedCache.version<USAGE_CACHE_VERSION||loadedCache.windowDays<USAGE_WINDOW_DAYS;

  const rootSpecs=buildRootSpecs({agyRoots,desktopRoot,cliRoot});
  const localSessions=discoverAgySessions(rootSpecs);
  const localIdSet=new Set(localSessions.map(s=>s.id));

  let rpcConversationsScanned=0,dbFilesOpened=0,dbFilesSkipped=0,desktopRpcAvailable=false;

  // 1) Primary local scan: transcript_full.jsonl + companion DB (covers CLI, Desktop, /btw, IDE, ACP, Orca, T3).
  for(const session of localSessions){
    if(session.effectiveMtime<statCutoffMs){
      dbFilesSkipped++;
      continue;
    }
    const prev=conversations[session.id];
    if(prev&&prev.fp===session.fp){
      dbFilesSkipped++;
      continue;
    }

    if(session.transcriptPath){
      try{
        const res=processTranscriptSession(session,keepKeys,labels);
        if(res.dbOpened)dbFilesOpened++;
        conversations[session.id]={
          s:session.src,
          lm:session.effectiveMtime,
          sc:0,
          // Only advance fingerprint when companion DB inspection succeeded (if DB exists);
          // transient busy/WAL states will retry cleanly on the next scan.
          fp:res.nativeOk?session.fp:null,
          sz:session.dbSize,
          n:res.count,
          d:res.days
        };
        cacheDirty=true;
      }catch{
        // Skip unreadable session without aborting the scan.
      }
      continue;
    }

    // DB-only session (no transcript_full.jsonl): prefer foreign-filtered steps.metadata;
    // fall back to incremental gen_metadata only for legacy/test schemas without step_type/status.
    if(session.dbPath){
      try{
        const nativeRes=readDb===readConversationDbIncremental
          ?inspectCompanionNativeDb(session.dbPath,session.id,[],[],new Set())
          :{ok:false,hasStepSchema:false};
        if(nativeRes.ok&&nativeRes.hasStepSchema){
          dbFilesOpened++;
          const days={};
          for(const rec of nativeRes.recoveredSteps){
            const dayKey=localDateKey(rec.timestampMs);
            if(!dayKey||!keepKeys.has(dayKey))continue;
            const {modelId,displayName}=resolveAgyDisplayAndId(rec.model??'unknown');
            mergeRecordIntoDays(days,labels,{
              modelId,displayName,
              inputTokens:rec.inputTokens,
              cacheReadTokens:rec.cacheReadTokens,
              cacheWriteTokens:rec.cacheWriteTokens,
              outputTokens:rec.outputTokens,
              responseOutputTokens:rec.responseOutputTokens,
              thinkingOutputTokens:rec.thinkingOutputTokens
            },dayKey);
          }
          conversations[session.id]={
            s:session.src,
            lm:session.effectiveMtime,
            sc:0,
            fp:session.fp,
            sz:session.dbSize,
            n:nativeRes.recoveredSteps.length,
            d:days
          };
          cacheDirty=true;
          continue;
        }

        // Legacy/custom readDb fallback (supports older schemas & unit-test DB fixtures).
        const shrunk=Boolean(prev?.sz&&session.dbSize<prev.sz*0.5);
        const fromIdx=shrunk?0:(prev?.n??0);
        const sameDayFastPath=Boolean(
          !shrunk&&prev?.lm&&Number.isFinite(prev.lm)&&
          localDateKey(prev.lm)===localDateKey(session.effectiveMtime)
        );
        const result=readDb(session.dbPath,fromIdx,{needStepTimes:!sameDayFastPath});
        dbFilesOpened++;
        const days=(shrunk||result.reset)?{}:structuredClone(prev?.d??{});
        const fallbackDay=localDateKey(session.effectiveMtime);
        for(const record of result.records){
          const dayKey=sameDayFastPath?fallbackDay:resolveRecordDayKey(record,result.stepTimes,session.effectiveMtime);
          if(dayKey&&keepKeys.has(dayKey))mergeRecordIntoDays(days,labels,record,dayKey);
        }
        conversations[session.id]={
          s:session.src,
          lm:session.effectiveMtime,
          sc:prev?.sc??0,
          fp:session.fp,
          sz:session.dbSize,
          n:result.nextGenIdx,
          d:days
        };
        cacheDirty=true;
      }catch{
        // Skip unreadable/corrupt DB without aborting the scan.
      }
    }
  }

  // 2) Optional RPC fallback ONLY when custom RPC is injected or no local Antigravity sessions exist.
  // Avoids spawning ps/lsof + language_server HTTPS calls on steady-state local scans.
  const shouldProbeRpc=typeof listTrajectories==='function'&&typeof rpc==='function'&&(
    listTrajectories!==trajectorySummaries||rpc!==callRPC||localSessions.length===0
  );
  if(shouldProbeRpc){
    try{
      const summaries=await listTrajectories();
      if(Array.isArray(summaries)){
        desktopRpcAvailable=true;
        for(const row of summaries){
          if(!row?.id||!UUID_RE.test(row.id))continue;
          if(localIdSet.has(row.id))continue;
          if(!Number.isFinite(row.lastModified)||row.lastModified<statCutoffMs)continue;
          const prev=conversations[row.id];
          if(prev&&prev.s==='r'&&prev.lm===row.lastModified&&prev.sc===row.stepCount){
            continue;
          }
          const shouldReset=Boolean(prev&&Number.isFinite(prev.sc)&&row.stepCount<prev.sc);
          const startOffset=shouldReset?0:(prev?.n??0);
          try{
            const {rawRecords,nextGenIdx}=await fetchRpcRecordsIncremental(row.id,startOffset,rpc);
            const parsed=rawRecords.map(parseRpcGenRecord).filter(Boolean);
            const days=shouldReset?{}:structuredClone(prev?.d??{});
            const sameDayFastPath=Boolean(
              !shouldReset&&prev?.lm&&Number.isFinite(prev.lm)&&
              localDateKey(prev.lm)===localDateKey(row.lastModified)
            );
            let stepTimes=null;
            if(!sameDayFastPath&&parsed.length>0&&desktopRoot){
              const needed=parsed.flatMap(r=>r.stepIndices);
              if(needed.length){
                stepTimes=readStepTimes(desktopRoot,row.id,needed);
              }
            }
            const fallbackDay=localDateKey(row.lastModified);
            for(const record of parsed){
              const dayKey=sameDayFastPath?fallbackDay:resolveRecordDayKey(record,stepTimes,row.lastModified);
              if(dayKey&&keepKeys.has(dayKey))mergeRecordIntoDays(days,labels,record,dayKey);
            }
            conversations[row.id]={
              s:'r',
              lm:row.lastModified,
              sc:row.stepCount,
              fp:prev?.fp??null,
              sz:prev?.sz??0,
              n:nextGenIdx,
              d:days
            };
            cacheDirty=true;
            rpcConversationsScanned++;
          }catch{
            // Ignore transient RPC error.
          }
        }
      }
    }catch{
      desktopRpcAvailable=false;
    }
  }

  const {pruned:cleaned}=pruneConversations(conversations,keepKeys,statCutoffMs);
  const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});

  const summary={
    version:USAGE_CACHE_VERSION,
    updatedAt:now,
    todayDate:todayKey,
    disclaimer:USAGE_DISCLAIMER,
    pricingUpdatedAt:pricing.updatedAt,
    pricingSource:pricing.source,
    pricingStale:pricing.stale,
    today:buildPeriodSummary(cleaned,labels,new Set([todayKey]),pricing.models),
    last3Days:buildPeriodSummary(cleaned,labels,threeDayKeys,pricing.models),
    last7Days:buildPeriodSummary(cleaned,labels,sevenDayKeys,pricing.models),
    last30Days:buildPeriodSummary(cleaned,labels,thirtyDayKeys,pricing.models),
    scan:{
      rpcConversationsScanned,
      dbFilesOpened,
      dbFilesSkipped,
      desktopRpcAvailable
    }
  };

  if(dataDir){
    fs.mkdirSync(dataDir,{recursive:true});
    atomicCompactJson(path.join(dataDir,USAGE_STATS_FILENAME),summary);
    if(cacheDirty||!fs.existsSync(path.join(dataDir,USAGE_CACHE_FILENAME))){
      atomicCompactJson(path.join(dataDir,USAGE_CACHE_FILENAME),{version:USAGE_CACHE_VERSION,windowDays:USAGE_WINDOW_DAYS,labels,conversations:cleaned});
    }
  }

  return {summary,scanned:true};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const dataDir=process.argv[2];
  const force=process.argv.includes('--force');
  if(!dataDir){process.exit(2);}
  const result=await scanAntigravityUsage({dataDir,force});
  process.stdout.write(JSON.stringify(result)+'\n');
}
