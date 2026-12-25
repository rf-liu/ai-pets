import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readJson} from './worker-state.mjs';
import {atomicCompactJson,computeTokenCost,ensurePricing,lookupModelPrice} from './model-pricing.mjs';
import {
  USAGE_CACHE_FILENAME,
  USAGE_CACHE_VERSION,
  USAGE_SCAN_INTERVAL_MS,
  USAGE_STATS_FILENAME,
  USAGE_WINDOW_DAYS,
  localDateKey,
  recentDateKeys,
  startOfWindowMs
} from './gemini-usage-stats.mjs';

export {
  USAGE_CACHE_FILENAME,
  USAGE_CACHE_VERSION,
  USAGE_SCAN_INTERVAL_MS,
  USAGE_STATS_FILENAME,
  USAGE_WINDOW_DAYS
};

export const CLAUDE_USAGE_DISCLAIMER='Claude 订阅按套餐计费，以上金额按 LiteLLM 公开的官方 API 单价折算（仅统计本机 Claude Code 与 Cowork，不含普通 Chat），并非实际扣费。';
export const DEFAULT_CLAUDE_ROOTS=[
  path.join(os.homedir(),'.claude','projects'),
  path.join(os.homedir(),'Library','Application Support','Claude','local-agent-mode-sessions')
];

const ABOVE_200K_THRESHOLD=200000;
const TUPLE_LEN=11;
const CHUNK_BYTES=64*1024;
const MAX_LINE_BYTES=8*1024*1024;
const MAX_TAIL_DEDUP=8;
const ACTIVE_DEDUP_WINDOW_MS=2*60*60*1000;
const USAGE_NEEDLE=Buffer.from('"usage"');
const DATE_SUFFIX=/-\d{8}$/;

function safeCounter(value){
  if(typeof value==='number')return Number.isSafeInteger(value)&&value>=0?value:null;
  if(typeof value==='string'&&/^(?:0|[1-9]\d*)$/.test(value)){
    const n=Number(value);
    return Number.isSafeInteger(n)&&n>=0?n:null;
  }
  return null;
}

function safeStat(filePath){
  try{return fs.statSync(filePath);}catch{return null;}
}

function emptyTuple(){
  return [0,0,0,0,0,0,0,0,0,0,0];
}

function ensureTuple(value){
  if(Array.isArray(value)&&value.length===TUPLE_LEN)return value.slice();
  return emptyTuple();
}

export function canonicalizeClaudeModel(rawModel){
  const raw=String(rawModel??'').trim();
  if(!raw||raw.startsWith('<'))return null;
  const modelId=raw.toLowerCase();
  const base=raw.replace(DATE_SUFFIX,'');
  // Format "claude-opus-5-5" -> "Claude Opus 5.5", "claude-sonnet-4-5" -> "Claude Sonnet 4.5"
  const claudeMatch=base.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(.+))?$/i);
  if(claudeMatch){
    const family=claudeMatch[1][0].toUpperCase()+claudeMatch[1].slice(1).toLowerCase();
    const version=claudeMatch[3]?`${claudeMatch[2]}.${claudeMatch[3]}`:claudeMatch[2];
    const extra=claudeMatch[4]?` ${claudeMatch[4]}`:'';
    return {modelId,displayName:`Claude ${family} ${version}${extra}`.trim()};
  }
  return {modelId,displayName:base||modelId};
}

function parseTimestampMs(value,fallbackMs){
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(typeof value==='string'&&value.trim()){
    const parsed=Date.parse(value);
    if(Number.isFinite(parsed))return parsed;
  }
  return fallbackMs;
}

function extractUsageRecord(lineStr,fallbackMs){
  let obj;
  try{obj=JSON.parse(lineStr);}catch{return null;}
  if(!obj||typeof obj!=='object')return null;
  const msg=obj.message&&typeof obj.message==='object'?obj.message:null;
  const usage=(msg?.usage&&typeof msg.usage==='object')?msg.usage:(obj.usage&&typeof obj.usage==='object'?obj.usage:null);
  if(!usage)return null;
  const rawModel=msg?.model??obj.model;
  const model=canonicalizeClaudeModel(rawModel);
  if(!model)return null;

  const inputTokens=safeCounter(usage.input_tokens??0)??0;
  const cacheReadTokens=safeCounter(usage.cache_read_input_tokens??0)??0;
  let cacheWriteTokens=safeCounter(usage.cache_creation_input_tokens??0)??0;
  if(cacheWriteTokens===0&&usage.cache_creation&&typeof usage.cache_creation==='object'){
    const e5=safeCounter(usage.cache_creation.ephemeral_5m_input_tokens??0)??0;
    const e1h=safeCounter(usage.cache_creation.ephemeral_1h_input_tokens??0)??0;
    cacheWriteTokens=e5+e1h;
  }
  const outputTokens=safeCounter(usage.output_tokens??0)??0;
  const totalTokens=inputTokens+cacheReadTokens+cacheWriteTokens+outputTokens;
  if(totalTokens<=0)return null;

  const ts=parseTimestampMs(obj.timestamp,fallbackMs);
  const dayKey=localDateKey(ts);
  if(!dayKey)return null;

  const msgId=typeof msg?.id==='string'&&msg.id.trim()?msg.id.trim():null;
  const reqId=typeof obj.requestId==='string'&&obj.requestId.trim()?obj.requestId.trim():null;
  const dedupKey=msgId||reqId||null;
  const isAbove200k=(inputTokens+cacheReadTokens+cacheWriteTokens)>ABOVE_200K_THRESHOLD;

  return {
    dedupKey,
    dayKey,
    modelId:model.modelId,
    displayName:model.displayName,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    isAbove200k
  };
}

function applyRecordToDays(days,labels,record,sign=1){
  if(sign>0&&record.displayName){
    const existing=labels[record.modelId];
    if(!existing||(existing===record.modelId&&record.displayName!==record.modelId)){
      labels[record.modelId]=record.displayName;
    }
  }
  if(!days[record.dayKey])days[record.dayKey]={};
  const day=days[record.dayKey];
  const t=day[record.modelId]?ensureTuple(day[record.modelId]):emptyTuple();
  t[0]=Math.max(0,t[0]+sign*record.inputTokens);
  t[1]=Math.max(0,t[1]+sign*record.cacheReadTokens);
  t[2]=Math.max(0,t[2]+sign*record.cacheWriteTokens);
  t[3]=Math.max(0,t[3]+sign*record.outputTokens);
  t[4]=Math.max(0,t[4]+sign*record.outputTokens);
  if(record.isAbove200k){
    t[6]=Math.max(0,t[6]+sign*record.inputTokens);
    t[7]=Math.max(0,t[7]+sign*record.cacheReadTokens);
    t[8]=Math.max(0,t[8]+sign*record.cacheWriteTokens);
    t[9]=Math.max(0,t[9]+sign*record.outputTokens);
  }
  t[10]=Math.max(0,t[10]+sign);
  if(t[0]+t[1]+t[2]+t[3]<=0&&t[10]<=0){
    delete day[record.modelId];
    if(Object.keys(day).length===0)delete days[record.dayKey];
  }else{
    day[record.modelId]=t;
  }
}

function betterChunk(prev,next){
  if(!prev)return true;
  if(next.outputTokens>prev.outputTokens)return true;
  if(next.outputTokens<prev.outputTokens)return false;
  const prevTotal=prev.inputTokens+prev.cacheReadTokens+prev.cacheWriteTokens+prev.outputTokens;
  const nextTotal=next.inputTokens+next.cacheReadTokens+next.cacheWriteTokens+next.outputTokens;
  return nextTotal>prevTotal;
}

function packSeenEntry(rec){
  return [rec.dayKey,rec.modelId,rec.inputTokens,rec.cacheReadTokens,rec.cacheWriteTokens,rec.outputTokens,rec.isAbove200k?1:0];
}

function unpackSeenEntry(arr){
  if(!Array.isArray(arr)||arr.length<7)return null;
  return {
    dayKey:String(arr[0]),
    modelId:String(arr[1]),
    displayName:'',
    inputTokens:Number(arr[2])||0,
    cacheReadTokens:Number(arr[3])||0,
    cacheWriteTokens:Number(arr[4])||0,
    outputTokens:Number(arr[5])||0,
    isAbove200k:Boolean(arr[6])
  };
}

// Fast incremental byte-offset JSONL reader: filters raw Buffer lines for '"usage"'
// before UTF-8 decoding or JSON.parse, and deduplicates streaming chunks by message.id.
export function readClaudeJsonlIncremental(filePath,fromOffset=0,{
  fallbackMs=Date.now(),
  keepKeys=null,
  days={},
  labels={},
  seedSeen=null
}={}){
  const seen=new Map();
  if(seedSeen&&typeof seedSeen==='object'){
    for(const [k,v] of Object.entries(seedSeen)){
      const unpacked=unpackSeenEntry(v);
      if(unpacked)seen.set(k,unpacked);
    }
  }
  const seenOrder=[...seen.keys()];
  const touchKey=k=>{
    const idx=seenOrder.indexOf(k);
    if(idx>=0)seenOrder.splice(idx,1);
    seenOrder.push(k);
  };

  let fd=null;
  let offset=Math.max(0,Math.trunc(fromOffset));
  let carry=Buffer.alloc(0);
  let carryOversized=false;
  let consumedBytes=offset;
  let recordsAdded=0;

  const processLineBuf=lineBuf=>{
    if(lineBuf.length<20||lineBuf.indexOf(USAGE_NEEDLE)<0)return;
    const rec=extractUsageRecord(lineBuf.toString('utf8'),fallbackMs);
    if(!rec)return;
    if(keepKeys&&!keepKeys.has(rec.dayKey))return;

    if(rec.dedupKey){
      const prev=seen.get(rec.dedupKey);
      if(!betterChunk(prev,rec))return;
      if(prev)applyRecordToDays(days,labels,prev,-1);
      applyRecordToDays(days,labels,rec,+1);
      seen.set(rec.dedupKey,rec);
      touchKey(rec.dedupKey);
      recordsAdded++;
    }else{
      applyRecordToDays(days,labels,rec,+1);
      recordsAdded++;
    }
  };

  try{
    fd=fs.openSync(filePath,'r');
    const chunk=Buffer.allocUnsafe(CHUNK_BYTES);
    let pos=offset;
    for(;;){
      const n=fs.readSync(fd,chunk,0,CHUNK_BYTES,pos);
      if(n<=0)break;
      pos+=n;
      let start=0;
      for(;;){
        const nl=chunk.indexOf(10,start);
        if(nl<0||nl>=n)break;
        const part=chunk.subarray(start,nl);
        if(!carryOversized){
          if(carry.length===0){
            processLineBuf(part);
          }else if(carry.length+part.length<=MAX_LINE_BYTES){
            processLineBuf(Buffer.concat([carry,part]));
          }
        }
        carry=Buffer.alloc(0);
        carryOversized=false;
        consumedBytes=pos-n+nl+1;
        start=nl+1;
      }
      if(start<n){
        const rem=chunk.subarray(start,n);
        if(!carryOversized){
          if(carry.length+rem.length>MAX_LINE_BYTES){
            carry=Buffer.alloc(0);
            carryOversized=true;
          }else{
            carry=carry.length?Buffer.concat([carry,rem]):Buffer.from(rem);
          }
        }
      }
    }
  }finally{
    if(fd!==null){try{fs.closeSync(fd);}catch{}}
  }

  const tailKeys=seenOrder.slice(-MAX_TAIL_DEDUP);
  const tailSeen={};
  for(const k of tailKeys){
    const rec=seen.get(k);
    if(rec)tailSeen[k]=packSeenEntry(rec);
  }
  return {nextOffset:consumedBytes,tailSeen,recordsAdded};
}

function listJsonlFiles(roots,statCutoffMs){
  const files=[];
  const seenReal=new Set();
  for(const root of roots){
    if(!root)continue;
    let base;
    try{base=fs.realpathSync(root);}catch{continue;}
    const stack=[base];
    while(stack.length){
      const dir=stack.pop();
      let entries;
      try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{continue;}
      for(const entry of entries){
        const full=path.join(dir,entry.name);
        if(entry.isDirectory()){
          stack.push(full);
          continue;
        }
        if(!entry.isFile()||!entry.name.endsWith('.jsonl'))continue;
        let real;
        try{real=fs.realpathSync(full);}catch{continue;}
        if(!real.startsWith(base+path.sep)||seenReal.has(real))continue;
        seenReal.add(real);
        const st=safeStat(real);
        if(!st||!st.isFile())continue;
        files.push({
          key:real,
          real,
          size:st.size,
          mtimeMs:st.mtimeMs,
          ino:st.ino,
          recent:st.mtimeMs>=statCutoffMs,
          fp:`${Math.trunc(st.mtimeMs)}:${st.size}:${st.ino}`
        });
      }
    }
  }
  return files;
}

function buildPeriodSummary(filesMap,labels,dayKeySet,pricingModels){
  const merged=new Map();
  for(const entry of Object.values(filesMap)){
    if(!entry?.d||typeof entry.d!=='object')continue;
    for(const [dayKey,models] of Object.entries(entry.d)){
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
    const displayName=labels[modelId]||canonicalizeClaudeModel(modelId)?.displayName||modelId;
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

function pruneFiles(filesMap,keepKeys,cutoffMs){
  const pruned={};
  let changed=false;
  for(const [id,entry] of Object.entries(filesMap)){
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

export function loadSavedUsageStats(dataDir){
  if(!dataDir)return null;
  const summary=readJson(path.join(dataDir,USAGE_STATS_FILENAME));
  if(!summary||typeof summary!=='object'||!summary.today||!summary.last7Days)return null;
  return summary;
}

function loadUsageCache(dataDir){
  if(!dataDir)return {version:0,windowDays:0,files:{},labels:{}};
  const parsed=readJson(path.join(dataDir,USAGE_CACHE_FILENAME));
  if(!parsed||typeof parsed!=='object')return {version:0,windowDays:0,files:{},labels:{}};
  const windowDays=Number.isSafeInteger(parsed.windowDays)?parsed.windowDays:0;
  const labels=parsed.labels&&typeof parsed.labels==='object'?parsed.labels:{};
  const files=(windowDays>=USAGE_WINDOW_DAYS&&parsed.files&&typeof parsed.files==='object')?parsed.files:{};
  return {
    version:Number.isSafeInteger(parsed.version)?parsed.version:0,
    windowDays,
    files,
    labels
  };
}

export async function scanClaudeUsage({
  dataDir,
  now=Date.now(),
  force=false,
  roots=DEFAULT_CLAUDE_ROOTS,
  fetchPricing=ensurePricing,
  fetchImpl=globalThis.fetch,
  readFileIncremental=readClaudeJsonlIncremental
}={}){
  const savedSummary=loadSavedUsageStats(dataDir);
  const todayKey=localDateKey(now);
  const threeDayKeys=new Set(recentDateKeys(now,3));
  const sevenDayKeys=new Set(recentDateKeys(now,7));
  const thirtyDayKeys=new Set(recentDateKeys(now,USAGE_WINDOW_DAYS));
  const keepKeys=new Set(recentDateKeys(now,USAGE_WINDOW_DAYS+1));
  const cutoffMs=startOfWindowMs(now,USAGE_WINDOW_DAYS);
  const statCutoffMs=cutoffMs-24*60*60*1000;
  const savedHasAllPeriods=Boolean(savedSummary?.last3Days&&savedSummary?.last30Days);

  if(!force&&savedHasAllPeriods&&savedSummary?.updatedAt&&now-savedSummary.updatedAt>=0&&now-savedSummary.updatedAt<USAGE_SCAN_INTERVAL_MS){
    if(savedSummary.todayDate===todayKey){
      return {summary:savedSummary,scanned:false};
    }
    const cache=loadUsageCache(dataDir);
    if(cache.windowDays>=USAGE_WINDOW_DAYS){
      const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});
      const {pruned}=pruneFiles(cache.files,keepKeys,statCutoffMs);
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
  const {pruned:filesMap,changed:prunedOnLoad}=pruneFiles(structuredClone(loadedCache.files),keepKeys,statCutoffMs);
  let cacheDirty=prunedOnLoad||loadedCache.windowDays<USAGE_WINDOW_DAYS;

  const discovered=listJsonlFiles(roots,statCutoffMs);
  let filesOpened=0,filesSkipped=0;

  for(const item of discovered){
    if(!item.recent){
      filesSkipped++;
      continue;
    }
    const prev=filesMap[item.key];
    if(prev&&prev.fp===item.fp){
      filesSkipped++;
      continue;
    }
    const replaced=Boolean(prev&&(item.size<(prev.off??0)||(prev.ino!==undefined&&prev.ino!==item.ino)));
    const fromOffset=replaced?0:(prev?.off??0);
    const days=replaced?{}:structuredClone(prev?.d??{});
    const seedSeen=replaced?null:(prev?.seen??null);
    try{
      const result=readFileIncremental(item.real,fromOffset,{
        fallbackMs:item.mtimeMs,
        keepKeys,
        days,
        labels,
        seedSeen
      });
      filesOpened++;
      const keepSeen=now-item.mtimeMs<ACTIVE_DEDUP_WINDOW_MS;
      filesMap[item.key]={
        lm:item.mtimeMs,
        fp:item.fp,
        ino:item.ino,
        off:result.nextOffset,
        ...(keepSeen&&Object.keys(result.tailSeen).length?{seen:result.tailSeen}:{}),
        d:days
      };
      cacheDirty=true;
    }catch{
      // Skip unreadable file without aborting the scan.
    }
  }

  const {pruned:cleaned}=pruneFiles(filesMap,keepKeys,statCutoffMs);
  const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});

  const summary={
    version:USAGE_CACHE_VERSION,
    updatedAt:now,
    todayDate:todayKey,
    disclaimer:CLAUDE_USAGE_DISCLAIMER,
    pricingUpdatedAt:pricing.updatedAt,
    pricingSource:pricing.source,
    pricingStale:pricing.stale,
    today:buildPeriodSummary(cleaned,labels,new Set([todayKey]),pricing.models),
    last3Days:buildPeriodSummary(cleaned,labels,threeDayKeys,pricing.models),
    last7Days:buildPeriodSummary(cleaned,labels,sevenDayKeys,pricing.models),
    last30Days:buildPeriodSummary(cleaned,labels,thirtyDayKeys,pricing.models),
    scan:{
      rpcConversationsScanned:0,
      dbFilesOpened:filesOpened,
      dbFilesSkipped:filesSkipped,
      desktopRpcAvailable:false
    }
  };

  if(dataDir){
    fs.mkdirSync(dataDir,{recursive:true});
    atomicCompactJson(path.join(dataDir,USAGE_STATS_FILENAME),summary);
    if(cacheDirty||!fs.existsSync(path.join(dataDir,USAGE_CACHE_FILENAME))){
      atomicCompactJson(path.join(dataDir,USAGE_CACHE_FILENAME),{version:USAGE_CACHE_VERSION,windowDays:USAGE_WINDOW_DAYS,labels,files:cleaned});
    }
  }

  return {summary,scanned:true};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const dataDir=process.argv[2];
  const force=process.argv.includes('--force');
  if(!dataDir){process.exit(2);}
  const result=await scanClaudeUsage({dataDir,force});
  process.stdout.write(JSON.stringify(result)+'\n');
}
