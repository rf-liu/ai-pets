import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {readJson} from './worker-state.mjs';
import {atomicCompactJson,computeTokenCost,ensurePricing,lookupModelPrice} from './model-pricing.mjs';
import {
  USAGE_SCAN_INTERVAL_MS,
  USAGE_STATS_FILENAME,
  USAGE_WINDOW_DAYS,
  localDateKey,
  recentDateKeys,
  startOfWindowMs
} from './gemini-usage-stats.mjs';

export {
  USAGE_SCAN_INTERVAL_MS,
  USAGE_STATS_FILENAME,
  USAGE_WINDOW_DAYS
};

export const USAGE_CACHE_VERSION=3;
export const USAGE_CACHE_FILENAME='usage-stats-cache.sqlite';
const CACHE_SCHEMA_VERSION=2;
const LEGACY_CACHE_JSON='usage-stats-cache.json';

export const CLAUDE_USAGE_DISCLAIMER='Claude 订阅按套餐计费，以上金额按 LiteLLM 公开的官方 API 单价折算（含 1 小时缓存写入单价；仅统计本机 Claude Code 与 Cowork，不含普通 Chat），并非实际扣费。';
export const DEFAULT_CLAUDE_ROOTS=[
  path.join(os.homedir(),'.claude','projects'),
  path.join(os.homedir(),'Library','Application Support','Claude','local-agent-mode-sessions')
];

const ABOVE_200K_THRESHOLD=200000;
const CHUNK_BYTES=256*1024;
const MAX_LINE_BYTES=8*1024*1024;
const TAIL_FINGERPRINT_BYTES=4096;
const USAGE_NEEDLE=Buffer.from('"usage"');
const ASSISTANT_NEEDLE=Buffer.from('"assistant"');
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

// Tail fingerprint over the last 4096 bytes before a byte cursor to detect external rewrites
// (adapted from CC Switch services/session_usage.rs claude_tail_fingerprint).
function claudeTailFingerprint(tailBuf){
  const h=createHash('sha256');
  h.update('claude-session-tail-v1');
  h.update(tailBuf);
  return h.digest('hex').slice(0,16);
}

function readTailBefore(fd,endOffset){
  const len=Math.max(0,Math.min(endOffset,TAIL_FINGERPRINT_BYTES));
  if(len===0)return Buffer.alloc(0);
  const buf=Buffer.allocUnsafe(len);
  let total=0;
  while(total<len){
    const n=fs.readSync(fd,buf,total,len-total,endOffset-len+total);
    if(n<=0)break;
    total+=n;
  }
  return total===len?buf:buf.subarray(0,total);
}

// Parse one Claude JSONL line (exact CC Switch services/session_usage.rs & parser.rs rules):
//   - only `type === "assistant"` lines are billable API responses
//   - extracts `usage.cache_creation.ephemeral_1h_input_tokens` for 1-hour cache billing
//   - imports any turn with at least one billable token (even short-lived workflow/subagent turns without stop_reason)
function extractUsageRecord(lineStr,fallbackMs,fileTag,lineByteOffset){
  let obj;
  try{obj=JSON.parse(lineStr);}catch{return null;}
  if(!obj||typeof obj!=='object'||obj.type!=='assistant')return null;
  const msg=obj.message&&typeof obj.message==='object'?obj.message:null;
  const usage=msg?.usage&&typeof msg.usage==='object'?msg.usage:null;
  if(!usage)return null;
  const model=canonicalizeClaudeModel(msg?.model);
  if(!model)return null;

  const inputTokens=safeCounter(usage.input_tokens??0)??0;
  const cacheReadTokens=safeCounter(usage.cache_read_input_tokens??0)??0;
  const cacheCreationObj=usage.cache_creation&&typeof usage.cache_creation==='object'?usage.cache_creation:null;
  const ephemeral5m=cacheCreationObj?(safeCounter(cacheCreationObj.ephemeral_5m_input_tokens??0)??0):0;
  const ephemeral1h=cacheCreationObj?(safeCounter(cacheCreationObj.ephemeral_1h_input_tokens??0)??0):0;
  let cacheWriteTokens=safeCounter(usage.cache_creation_input_tokens??0)??0;
  if(cacheWriteTokens===0&&(ephemeral5m>0||ephemeral1h>0)){
    cacheWriteTokens=ephemeral5m+ephemeral1h;
  }
  const cacheWrite1hTokens=Math.min(cacheWriteTokens,ephemeral1h);
  const outputTokens=safeCounter(usage.output_tokens??0)??0;
  const hasBillable=inputTokens>0||outputTokens>0||cacheReadTokens>0||cacheWriteTokens>0;
  if(!hasBillable)return null;

  const ts=parseTimestampMs(obj.timestamp,fallbackMs);
  const dayKey=localDateKey(ts);
  if(!dayKey)return null;

  const msgId=typeof msg?.id==='string'&&msg.id.trim()?msg.id.trim():null;
  const reqId=typeof obj.requestId==='string'&&obj.requestId.trim()?obj.requestId.trim():null;
  const dedupKey=msgId
    ?msgId
    :(reqId?`r:${reqId}`:`a:${fileTag}:${lineByteOffset}`);
  const stopReason=typeof msg?.stop_reason==='string'&&msg.stop_reason.trim()?msg.stop_reason.trim():null;
  const hasStopReason=stopReason?1:0;
  const isAbove200k=(inputTokens+cacheReadTokens+cacheWriteTokens)>ABOVE_200K_THRESHOLD?1:0;

  return {
    dedupKey,
    dayKey,
    modelId:model.modelId,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite1hTokens,
    outputTokens,
    hasStopReason,
    isAbove200k
  };
}

// Prefer entries with stop_reason; among equal stop_reason presence, prefer higher output_tokens
// (exact CC Switch services/session_usage.rs selection rule).
function shouldReplaceRecord(prev,next){
  if(!prev)return true;
  if(next.hasStopReason!==prev.hasStopReason)return next.hasStopReason>prev.hasStopReason;
  if(next.outputTokens!==prev.outputTokens)return next.outputTokens>prev.outputTokens;
  const prevTot=prev.inputTokens+prev.cacheReadTokens+prev.cacheWriteTokens+prev.outputTokens;
  const nextTot=next.inputTokens+next.cacheReadTokens+next.cacheWriteTokens+next.outputTokens;
  return nextTot>prevTot;
}

// Fast incremental byte-offset JSONL reader with single-read 4KB tail-fingerprint rewrite detection
// and incomplete-tail protection (only advances cursor past complete '\n'-terminated lines).
export function readClaudeJsonlIncremental(filePath,fromOffset=0,{
  fallbackMs=Date.now(),
  keepKeys=null,
  expectedTailFingerprint=null
}={}){
  const fileTag=createHash('sha256').update(filePath).digest('hex').slice(0,12);
  let fd=null;
  let startOffset=Math.max(0,Math.trunc(fromOffset));
  let rewound=false;
  const records=new Map();

  const processLineBuf=(lineBuf,lineStartOffset)=>{
    if(lineBuf.length<20||lineBuf.indexOf(USAGE_NEEDLE)<0||lineBuf.indexOf(ASSISTANT_NEEDLE)<0)return;
    const rec=extractUsageRecord(lineBuf.toString('utf8'),fallbackMs,fileTag,lineStartOffset);
    if(!rec)return;
    if(keepKeys&&!keepKeys.has(rec.dayKey))return;
    const prev=records.get(rec.dedupKey);
    if(shouldReplaceRecord(prev,rec))records.set(rec.dedupKey,rec);
  };

  let committedOffset=0;
  let incompleteTail=false;
  let tailFingerprint=null;

  try{
    fd=fs.openSync(filePath,'r');
    const st=fs.fstatSync(fd);
    if(startOffset>0){
      if(startOffset>st.size){
        startOffset=0;
        rewound=true;
      }else if(expectedTailFingerprint){
        const seed=readTailBefore(fd,startOffset);
        if(claudeTailFingerprint(seed)!==expectedTailFingerprint){
          startOffset=0;
          rewound=true;
        }
      }
    }
    committedOffset=startOffset;

    const chunk=Buffer.allocUnsafe(CHUNK_BYTES);
    let pos=startOffset;
    let carry=Buffer.alloc(0);
    let carryStart=startOffset;
    let carryOversized=false;

    for(;;){
      const n=fs.readSync(fd,chunk,0,CHUNK_BYTES,pos);
      if(n<=0)break;
      const chunkStart=pos;
      pos+=n;
      let start=0;
      for(;;){
        const nl=chunk.indexOf(10,start);
        if(nl<0||nl>=n)break;
        const part=chunk.subarray(start,nl);
        const lineStart=carry.length?carryStart:(chunkStart+start);
        if(!carryOversized){
          if(carry.length===0){
            processLineBuf(part,lineStart);
          }else if(carry.length+part.length<=MAX_LINE_BYTES){
            processLineBuf(Buffer.concat([carry,part]),lineStart);
          }
        }
        carry=Buffer.alloc(0);
        carryOversized=false;
        committedOffset=chunkStart+nl+1;
        start=nl+1;
      }
      if(start<n){
        const rem=chunk.subarray(start,n);
        if(carry.length===0&&!carryOversized)carryStart=chunkStart+start;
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

    // Trailing partial line without '\n': parse if complete JSON, but do NOT advance
    // committedOffset past it so the next scan confirms the finalized line.
    if(carry.length>0){
      incompleteTail=true;
      if(!carryOversized){
        processLineBuf(carry,carryStart);
      }
    }

    // Read the 4KB tail once at committedOffset instead of concatenating buffers on every line.
    tailFingerprint=claudeTailFingerprint(readTailBefore(fd,committedOffset));
  }finally{
    if(fd!==null){try{fs.closeSync(fd);}catch{}}
  }

  return {
    nextOffset:committedOffset,
    tailFingerprint,
    incompleteTail,
    rewound,
    records:[...records.values()]
  };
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
        if(!entry.name.endsWith('.jsonl'))continue;
        const isLink=entry.isSymbolicLink();
        if(!entry.isFile()&&!isLink)continue;
        let real=full;
        if(isLink){
          try{real=fs.realpathSync(full);}catch{continue;}
          if(!real.startsWith(base+path.sep))continue;
        }
        if(seenReal.has(real))continue;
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

function initCacheSchema(db){
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -8000;
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file_cursors (
      file_path TEXT PRIMARY KEY,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      ino INTEGER NOT NULL,
      byte_offset INTEGER NOT NULL,
      tail_fingerprint TEXT,
      fp TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS claude_messages (
      dedup_key TEXT PRIMARY KEY,
      day_key TEXT NOT NULL,
      model_id TEXT NOT NULL,
      input_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      cache_write_1h_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      has_stop_reason INTEGER NOT NULL,
      is_above_200k INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_claude_messages_day ON claude_messages(day_key);
  `);
}

function readCacheMeta(db){
  try{
    const verRow=db.prepare("SELECT value FROM meta WHERE key = 'version'").get();
    const schRow=db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
    return {version:verRow?Number(verRow.value):0,schema:schRow?Number(schRow.value):0};
  }catch{
    return {version:0,schema:0};
  }
}

function loadCursorsReadOnly(dbPath){
  if(!dbPath||!fs.existsSync(dbPath))return {valid:false,cursors:new Map()};
  let db;
  try{
    db=new DatabaseSync(dbPath,{readOnly:true});
    const {version,schema}=readCacheMeta(db);
    if(version<USAGE_CACHE_VERSION||schema<CACHE_SCHEMA_VERSION)return {valid:false,cursors:new Map()};
    const cursors=new Map();
    for(const row of db.prepare('SELECT file_path, mtime_ms, size, ino, byte_offset, tail_fingerprint, fp FROM file_cursors').iterate()){
      cursors.set(row.file_path,{
        mtimeMs:row.mtime_ms,
        size:row.size,
        ino:row.ino,
        byteOffset:row.byte_offset,
        tailFingerprint:row.tail_fingerprint??null,
        fp:row.fp
      });
    }
    return {valid:true,cursors,dbVersion:version};
  }catch{
    return {valid:false,cursors:new Map()};
  }finally{
    try{db?.close();}catch{}
  }
}

function checkNeedsPruneReadOnly(dbPath,minKeepDay,statCutoffMs){
  if(!dbPath||!fs.existsSync(dbPath))return false;
  let db;
  try{
    db=new DatabaseSync(dbPath,{readOnly:true});
    const oldMsg=db.prepare('SELECT 1 FROM claude_messages WHERE day_key < ? LIMIT 1').get(minKeepDay);
    if(oldMsg)return true;
    const oldCur=db.prepare('SELECT 1 FROM file_cursors WHERE mtime_ms < ? LIMIT 1').get(statCutoffMs);
    return Boolean(oldCur);
  }catch{
    return false;
  }finally{
    try{db?.close();}catch{}
  }
}

function queryDailyAggregates(db,minDayKey){
  const byDay=new Map();
  const stmt=db.prepare(`
    SELECT
      day_key,
      model_id,
      SUM(input_tokens) AS inp,
      SUM(cache_read_tokens) AS cr,
      SUM(cache_write_tokens) AS cw,
      SUM(cache_write_1h_tokens) AS cw1h,
      SUM(output_tokens) AS outp,
      SUM(CASE WHEN is_above_200k = 1 THEN input_tokens ELSE 0 END) AS inp200k,
      SUM(CASE WHEN is_above_200k = 1 THEN cache_read_tokens ELSE 0 END) AS cr200k,
      SUM(CASE WHEN is_above_200k = 1 THEN cache_write_tokens ELSE 0 END) AS cw200k,
      SUM(CASE WHEN is_above_200k = 1 THEN cache_write_1h_tokens ELSE 0 END) AS cw1h200k,
      SUM(CASE WHEN is_above_200k = 1 THEN output_tokens ELSE 0 END) AS out200k,
      COUNT(*) AS calls
    FROM claude_messages
    WHERE day_key >= ?
    GROUP BY day_key, model_id
  `);
  for(const row of stmt.iterate(minDayKey)){
    let dayMap=byDay.get(row.day_key);
    if(!dayMap){dayMap=new Map();byDay.set(row.day_key,dayMap);}
    dayMap.set(row.model_id,{
      inputTokens:Number(row.inp??0),
      cacheReadTokens:Number(row.cr??0),
      cacheWriteTokens:Number(row.cw??0),
      cacheWrite1hTokens:Number(row.cw1h??0),
      outputTokens:Number(row.outp??0),
      input200k:Number(row.inp200k??0),
      cacheRead200k:Number(row.cr200k??0),
      cacheWrite200k:Number(row.cw200k??0),
      cacheWrite1h200k:Number(row.cw1h200k??0),
      output200k:Number(row.out200k??0),
      calls:Number(row.calls??0)
    });
  }
  return {byDay};
}

function buildPeriodSummary(byDay,dayKeySet,pricingModels){
  const merged=new Map();
  for(const dayKey of dayKeySet){
    const dayMap=byDay.get(dayKey);
    if(!dayMap)continue;
    for(const [modelId,bucket] of dayMap.entries()){
      let acc=merged.get(modelId);
      if(!acc){
        acc={
          inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,cacheWrite1hTokens:0,outputTokens:0,
          input200k:0,cacheRead200k:0,cacheWrite200k:0,cacheWrite1h200k:0,output200k:0,calls:0
        };
        merged.set(modelId,acc);
      }
      acc.inputTokens+=bucket.inputTokens;
      acc.cacheReadTokens+=bucket.cacheReadTokens;
      acc.cacheWriteTokens+=bucket.cacheWriteTokens;
      acc.cacheWrite1hTokens+=bucket.cacheWrite1hTokens;
      acc.outputTokens+=bucket.outputTokens;
      acc.input200k+=bucket.input200k;
      acc.cacheRead200k+=bucket.cacheRead200k;
      acc.cacheWrite200k+=bucket.cacheWrite200k;
      acc.cacheWrite1h200k+=bucket.cacheWrite1h200k;
      acc.output200k+=bucket.output200k;
      acc.calls+=bucket.calls;
    }
  }

  let totalTokens=0,inputTokens=0,cacheReadTokens=0,cacheWriteTokens=0,outputTokens=0,responseOutputTokens=0,thinkingOutputTokens=0,calls=0;
  let knownCostSum=0,pricedModelCount=0,hasUnknownPrice=false;
  const rows=[];

  for(const [modelId,acc] of merged.entries()){
    const modelTotal=acc.inputTokens+acc.cacheReadTokens+acc.cacheWriteTokens+acc.outputTokens;
    if(modelTotal<=0)continue;
    const displayName=canonicalizeClaudeModel(modelId)?.displayName||modelId;
    const match=lookupModelPrice(pricingModels,modelId,displayName);
    const {priceKnown,estimatedCostUsd}=computeTokenCost(acc,match?.price??null);
    if(priceKnown&&estimatedCostUsd!==null){
      knownCostSum+=estimatedCostUsd;
      pricedModelCount++;
    }else{
      hasUnknownPrice=true;
    }
    totalTokens+=modelTotal;
    inputTokens+=acc.inputTokens;
    cacheReadTokens+=acc.cacheReadTokens;
    cacheWriteTokens+=acc.cacheWriteTokens;
    outputTokens+=acc.outputTokens;
    responseOutputTokens+=acc.outputTokens;
    calls+=acc.calls;
    rows.push({
      modelId,
      displayName,
      totalTokens:modelTotal,
      inputTokens:acc.inputTokens,
      cacheReadTokens:acc.cacheReadTokens,
      cacheWriteTokens:acc.cacheWriteTokens,
      outputTokens:acc.outputTokens,
      responseOutputTokens:acc.outputTokens,
      thinkingOutputTokens:0,
      calls:acc.calls,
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

export function loadSavedUsageStats(dataDir){
  if(!dataDir)return null;
  const summary=readJson(path.join(dataDir,USAGE_STATS_FILENAME));
  if(!summary||typeof summary!=='object'||!summary.today||!summary.last7Days)return null;
  return summary;
}

function buildAllPeriodsFromDb(db,minKeepDay,todayKey,threeDayKeys,sevenDayKeys,thirtyDayKeys,pricingModels){
  const {byDay}=queryDailyAggregates(db,minKeepDay);
  return {
    today:buildPeriodSummary(byDay,new Set([todayKey]),pricingModels),
    last3Days:buildPeriodSummary(byDay,threeDayKeys,pricingModels),
    last7Days:buildPeriodSummary(byDay,sevenDayKeys,pricingModels),
    last30Days:buildPeriodSummary(byDay,thirtyDayKeys,pricingModels)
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
  const thirtyDayList=recentDateKeys(now,USAGE_WINDOW_DAYS);
  const thirtyDayKeys=new Set(thirtyDayList);
  const keepList=recentDateKeys(now,USAGE_WINDOW_DAYS+1);
  const keepKeys=new Set(keepList);
  const minKeepDay=keepList[keepList.length-1];
  const cutoffMs=startOfWindowMs(now,USAGE_WINDOW_DAYS);
  const statCutoffMs=cutoffMs-24*60*60*1000;
  const cachePath=dataDir?path.join(dataDir,USAGE_CACHE_FILENAME):null;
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
    if(cachePath&&fs.existsSync(cachePath)){
      let roDb;
      try{
        roDb=new DatabaseSync(cachePath,{readOnly:true});
        const meta=readCacheMeta(roDb);
        if(meta.version>=USAGE_CACHE_VERSION&&meta.schema>=CACHE_SCHEMA_VERSION){
          const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});
          const periods=buildAllPeriodsFromDb(roDb,minKeepDay,todayKey,threeDayKeys,sevenDayKeys,thirtyDayKeys,pricing.models);
          return {
            summary:{
              ...savedSummary,
              todayDate:todayKey,
              pricingUpdatedAt:pricing.updatedAt,
              pricingSource:pricing.source,
              pricingStale:pricing.stale,
              ...periods
            },
            scanned:false
          };
        }
      }catch{
        // Fall through to full scan if cache DB is unreadable.
      }finally{
        try{roDb?.close();}catch{}
      }
    }
  }

  const cursorState=cachePath?loadCursorsReadOnly(cachePath):{valid:false,cursors:new Map()};
  const discovered=listJsonlFiles(roots,statCutoffMs);
  const toScan=[];
  let filesSkipped=0;

  for(const item of discovered){
    if(!item.recent){
      filesSkipped++;
      continue;
    }
    const prev=cursorState.valid?cursorState.cursors.get(item.key):null;
    if(prev&&prev.fp===item.fp){
      filesSkipped++;
      continue;
    }
    toScan.push({item,prev});
  }

  const needsPrune=cursorState.valid&&cachePath?checkNeedsPruneReadOnly(cachePath,minKeepDay,statCutoffMs):false;

  // Fast read-only path: when no files changed and nothing needs pruning, never open cache for writing!
  if(cursorState.valid&&cachePath&&toScan.length===0&&!needsPrune){
    const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});
    let roDb;
    let periods;
    try{
      roDb=new DatabaseSync(cachePath,{readOnly:true});
      periods=buildAllPeriodsFromDb(roDb,minKeepDay,todayKey,threeDayKeys,sevenDayKeys,thirtyDayKeys,pricing.models);
    }finally{
      try{roDb?.close();}catch{}
    }
    const summary={
      version:USAGE_CACHE_VERSION,
      updatedAt:now,
      todayDate:todayKey,
      disclaimer:CLAUDE_USAGE_DISCLAIMER,
      pricingUpdatedAt:pricing.updatedAt,
      pricingSource:pricing.source,
      pricingStale:pricing.stale,
      ...periods,
      scan:{
        rpcConversationsScanned:0,
        dbFilesOpened:0,
        dbFilesSkipped:filesSkipped,
        desktopRpcAvailable:false
      }
    };
    if(dataDir){
      fs.mkdirSync(dataDir,{recursive:true});
      atomicCompactJson(path.join(dataDir,USAGE_STATS_FILENAME),summary);
    }
    return {summary,scanned:true};
  }

  // Parse changed files before opening the write transaction.
  const scannedResults=[];
  let filesOpened=0;
  for(const {item,prev} of toScan){
    const replaced=Boolean(prev&&(item.size<prev.byteOffset||prev.ino!==item.ino));
    const fromOffset=replaced?0:(prev?.byteOffset??0);
    const expectedTailFingerprint=replaced?null:(prev?.tailFingerprint??null);
    try{
      const result=readFileIncremental(item.real,fromOffset,{
        fallbackMs:item.mtimeMs,
        keepKeys,
        expectedTailFingerprint
      });
      filesOpened++;
      scannedResults.push({item,result});
    }catch{
      // Skip unreadable file without aborting the scan.
    }
  }

  if(dataDir)fs.mkdirSync(dataDir,{recursive:true});
  const dbTarget=cachePath||':memory:';
  // If upgrading from a corrupt or older cache DB, recreate cleanly.
  if(cachePath&&!cursorState.valid&&fs.existsSync(cachePath)){
    for(const suffix of ['','-wal','-shm','-journal']){
      try{fs.unlinkSync(cachePath+suffix);}catch{}
    }
  }

  const pricing=await fetchPricing(dataDir,{now,fetchImpl,force:false});
  let db;
  let periods;
  try{
    db=new DatabaseSync(dbTarget);
    initCacheSchema(db);
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', ?)").run(String(USAGE_CACHE_VERSION));
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema', ?)").run(String(CACHE_SCHEMA_VERSION));

      const upsertMsg=db.prepare(`
        INSERT INTO claude_messages (
          dedup_key, day_key, model_id,
          input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
          output_tokens, has_stop_reason, is_above_200k
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dedup_key) DO UPDATE SET
          day_key = excluded.day_key,
          model_id = excluded.model_id,
          input_tokens = excluded.input_tokens,
          cache_read_tokens = excluded.cache_read_tokens,
          cache_write_tokens = excluded.cache_write_tokens,
          cache_write_1h_tokens = excluded.cache_write_1h_tokens,
          output_tokens = excluded.output_tokens,
          has_stop_reason = excluded.has_stop_reason,
          is_above_200k = excluded.is_above_200k
        WHERE excluded.has_stop_reason > claude_messages.has_stop_reason
           OR (excluded.has_stop_reason = claude_messages.has_stop_reason
               AND excluded.output_tokens > claude_messages.output_tokens)
      `);
      const upsertCursor=db.prepare(`
        INSERT OR REPLACE INTO file_cursors (
          file_path, mtime_ms, size, ino, byte_offset, tail_fingerprint, fp
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for(const {item,result} of scannedResults){
        for(const rec of result.records){
          upsertMsg.run(
            rec.dedupKey,
            rec.dayKey,
            rec.modelId,
            rec.inputTokens,
            rec.cacheReadTokens,
            rec.cacheWriteTokens,
            rec.cacheWrite1hTokens,
            rec.outputTokens,
            rec.hasStopReason,
            rec.isAbove200k
          );
        }
        upsertCursor.run(
          item.key,
          item.mtimeMs,
          item.size,
          item.ino,
          result.nextOffset,
          result.tailFingerprint??null,
          item.fp
        );
      }

      db.prepare('DELETE FROM claude_messages WHERE day_key < ?').run(minKeepDay);
      db.prepare('DELETE FROM file_cursors WHERE mtime_ms < ?').run(statCutoffMs);
      db.exec('COMMIT');
    }catch(err){
      try{db.exec('ROLLBACK');}catch{}
      throw err;
    }

    periods=buildAllPeriodsFromDb(db,minKeepDay,todayKey,threeDayKeys,sevenDayKeys,thirtyDayKeys,pricing.models);
  }finally{
    try{db?.close();}catch{}
  }

  // Remove obsolete v2 JSON cache once v3 SQLite cache is written cleanly.
  if(dataDir){
    try{fs.unlinkSync(path.join(dataDir,LEGACY_CACHE_JSON));}catch{}
  }

  const summary={
    version:USAGE_CACHE_VERSION,
    updatedAt:now,
    todayDate:todayKey,
    disclaimer:CLAUDE_USAGE_DISCLAIMER,
    pricingUpdatedAt:pricing.updatedAt,
    pricingSource:pricing.source,
    pricingStale:pricing.stale,
    ...periods,
    scan:{
      rpcConversationsScanned:0,
      dbFilesOpened:filesOpened,
      dbFilesSkipped:filesSkipped,
      desktopRpcAvailable:false
    }
  };

  if(dataDir){
    atomicCompactJson(path.join(dataDir,USAGE_STATS_FILENAME),summary);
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
