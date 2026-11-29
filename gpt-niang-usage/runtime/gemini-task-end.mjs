import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {conversationDatabase} from './gemini-generation-index.mjs';
import {visitMetadata,stepMetadata,protobufTimestamp} from './gemini-step-time.mjs';
import {openReadOnlySqlite} from './gemini-usage-stats.mjs';

const UUID_RE=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NORMAL_REASONS=new Set(['EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL','EXECUTOR_TERMINATION_REASON_TERMINAL_STEP_TYPE']);
const REASON_ENUM_TO_NAME=new Map([
  [4,'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL'],
  [8,'EXECUTOR_TERMINATION_REASON_TERMINAL_STEP_TYPE']
]);
export const DEFAULT_SUMMARY_DB=path.join(os.homedir(),'.gemini','antigravity','conversation_summaries.db');
export const DEFAULT_DESKTOP_CONVERSATIONS_ROOT=path.join(os.homedir(),'.gemini','antigravity','conversations');
export function hasUnfinishedWork(row){
  return row.status!=='CASCADE_RUN_STATUS_IDLE'||row.notFullyIdle||row.hasActiveChildren||row.hasRunningSubagents||row.waitingStepCount>0;
}
export function fullyIdle(row){
  return !hasUnfinishedWork(row)&&NORMAL_REASONS.has(row.reason)&&!row.killed&&!row.interrupted&&row.waitingStepCount===0;
}
// AGY can report the parent IDLE without hasRunningSubagents while a linked
// browser agent is RUNNING. Use explicit IDs, never titles or activity text.
export function activeDescendantRoots(rows){
  const byId=new Map(rows.map(row=>[row.id,row])),blocked=new Set();
  for(const row of rows){
    if(!hasUnfinishedWork(row))continue;
    if(row.rootId&&row.rootId!==row.id)blocked.add(row.rootId);
    const seen=new Set([row.id]);let parent=row.parentId;
    while(parent&&!seen.has(parent)){
      seen.add(parent);blocked.add(parent);parent=byId.get(parent)?.parentId;
    }
  }
  return blocked;
}
export function executorMetadata(bytes){
  try{
    const result={reason:0,invocations:0,lastStepIndex:0,autoContinue:false,executionId:null,error:false};
    visitMetadata(bytes,(field,wire,value)=>{
      if(wire===0&&[1,2,3].includes(field)){
        const number=Number(value);if(!Number.isSafeInteger(number)||number<0)throw new Error('Invalid executor counter');
        result[field===1?'reason':field===2?'invocations':'lastStepIndex']=number;
      }else if(field===4&&wire===0)result.autoContinue=value!==0n;
      else if(field===9&&wire===2&&value.length>0&&value.length<=256)result.executionId=value.toString('utf8');
      else if(field===12&&wire===2)result.error=value.length>0;
    });
    return result;
  }catch{return null;}
}
export function verifiedTaskEnd(row,execution,steps){
  const user=row.lastUserInputStepIndex;
  if(!fullyIdle(row)||!Number.isSafeInteger(user)||user<0||!execution?.executionId||execution.error||execution.autoContinue||
    ![4,8].includes(execution.reason)||execution.lastStepIndex<=user||execution.lastStepIndex>=row.stepCount)return null;
  // Summary reasons can describe the previous executor. The database must agree.
  if((execution.reason===4)!==(row.reason==='EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL'))return null;
  const first=steps.find(step=>step.idx===user),last=steps.find(step=>step.idx===execution.lastStepIndex);
  if(first?.step_type!==14||first.status!==3||last?.status!==3)return null;
  if(!(execution.reason===4&&last.step_type===15 || execution.reason===8&&last.step_type===2))return null;
  // A final-looking reply can precede completion of an earlier browser/tool
  // invocation. Check the entire current input interval, not only the tail.
  const terminalStatuses=new Set([3,4,5,6,7,12]);
  if(steps.some(step=>step.idx>=user&&step.idx<row.stepCount&&!terminalStatuses.has(step.status)))return null;
  // Only completed housekeeping may follow the final reply. Generic tools,
  // another user input, waiting steps and partial reads cannot prove an end.
  const trailing=steps.filter(step=>step.idx>execution.lastStepIndex);
  if(trailing.length!==row.stepCount-execution.lastStepIndex-1||trailing.some(step=>step.status!==3||![23,101].includes(step.step_type)))return null;
  const begin=stepMetadata(Buffer.from(first.metadata??'','hex')),end=stepMetadata(Buffer.from(last.metadata??'','hex'));
  if(!begin||![3,4].includes(begin.source)||!end||end.executionId!==execution.executionId)return null;
  const endedAt=end.completedAt??end.generatedAt;
  if(!Number.isFinite(begin.createdAt)||!Number.isFinite(endedAt)||endedAt<=begin.createdAt)return null;
  return {userInputStepIndex:user,lastStepIndex:execution.lastStepIndex,executionId:execution.executionId,
    startedAt:begin.createdAt,endedAt,invocations:execution.invocations};
}
function parseSqliteTimestamp(value){
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(typeof value!=='string'||!value.trim()||value.startsWith('0001-01-01'))return NaN;
  return Date.parse(value.trim().replace(' ','T'));
}

export function parseRawSummary(rawBytes){
  const result={
    title:'',stepCount:null,lastModified:NaN,lastUserInputTime:NaN,lastUserInputStepIndex:null,
    depth:null,parentId:null,rootId:null,sourceEnum:null,
    notFullyIdle:false,killed:false,interrupted:false,hasActiveChildren:false,hasRunningSubagents:false,
    reason:''
  };
  if(!rawBytes||!rawBytes.length)return result;
  const bytes=Buffer.isBuffer(rawBytes)?rawBytes:Buffer.from(rawBytes.buffer,rawBytes.byteOffset,rawBytes.byteLength);
  try{
    visitMetadata(bytes,(field,wire,value)=>{
      if(field===1&&wire===2&&value.length<=512){
        result.title=value.toString('utf8').split('\n')[0].trim().slice(0,120);
      }else if(field===2&&wire===0){
        const n=Number(value);if(Number.isSafeInteger(n)&&n>=0)result.stepCount=n;
      }else if(field===3&&wire===2){
        const ts=protobufTimestamp(value);if(Number.isFinite(ts))result.lastModified=ts;
      }else if(field===10&&wire===2){
        const ts=protobufTimestamp(value);if(Number.isFinite(ts))result.lastUserInputTime=ts;
      }else if(field===16&&wire===0){
        const n=Number(value);if(Number.isSafeInteger(n)&&n>=0)result.lastUserInputStepIndex=n;
      }else if(field===17&&wire===2){
        visitMetadata(value,(sf,sw,sv)=>{
          if(sf===5&&sw===2&&sv.length>0&&sv.length<=64){
            const s=sv.toString('utf8');if(UUID_RE.test(s))result.parentId=s;
          }else if(sf===6&&sw===2&&sv.length>0&&sv.length<=64){
            const s=sv.toString('utf8');if(UUID_RE.test(s))result.rootId=s;
          }else if(sf===17&&sw===0){
            const n=Number(sv);if(Number.isSafeInteger(n)&&n>=0)result.depth=n;
          }
        });
      }else if(field===20&&wire===0){
        result.sourceEnum=Number(value);
      }else if(field===21&&wire===0){
        result.notFullyIdle=value!==0n;
      }else if(field===23&&wire===0){
        result.killed=value!==0n;
      }else if(field===24&&wire===0){
        result.interrupted=value!==0n;
      }else if(field===26&&wire===0){
        result.hasActiveChildren=value!==0n;
      }else if(field===28&&wire===0){
        result.reason=REASON_ENUM_TO_NAME.get(Number(value))??'';
      }else if(field===29&&wire===0){
        result.hasRunningSubagents=value!==0n;
      }
    });
  }catch{}
  return result;
}

export function localCompletionSummaries({summaryDb=DEFAULT_SUMMARY_DB,limit=64}={}){
  if(!summaryDb)return [];
  let real;
  try{real=fs.realpathSync(summaryDb);}catch{return [];}
  let db;
  try{
    db=openReadOnlySqlite(real);
    const parentMap=new Map();
    try{
      for(const p of db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()){
        if(typeof p.conversation_id==='string'&&typeof p.parent_id==='string'&&UUID_RE.test(p.parent_id)){
          parentMap.set(p.conversation_id,p.parent_id);
        }
      }
    }catch{}
    const safeLimit=Math.max(1,Math.min(256,Math.trunc(Number(limit)||64)));
    const rows=db.prepare(`
      SELECT conversation_id, title, step_count, last_modified_time, status, source,
             parent_conversation_id, nesting_depth, not_fully_idle, killed,
             last_user_input_time, last_user_input_step_index, raw_summary
      FROM conversation_summaries
      WHERE conversation_id IN (
        SELECT conversation_id FROM conversation_summaries
        WHERE (status != 'CASCADE_RUN_STATUS_IDLE' OR not_fully_idle != 0)
          AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
        UNION
        SELECT conversation_id FROM (
          SELECT conversation_id FROM conversation_summaries
          WHERE source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
          ORDER BY last_modified_time DESC
          LIMIT ?
        )
      )
      ORDER BY last_modified_time DESC
    `).all(safeLimit);
    const out=[];
    for(const row of rows){
      const id=String(row.conversation_id??'');
      if(!UUID_RE.test(id))continue;
      const source=String(row.source??'');
      const parsed=parseRawSummary(row.raw_summary);
      if(source==='CORTEX_TRAJECTORY_SOURCE_CLI'||parsed.sourceEnum===17)continue;
      const sqlMod=parseSqliteTimestamp(row.last_modified_time);
      const lastModified=Number.isFinite(parsed.lastModified)?parsed.lastModified:sqlMod;
      const sqlInputTime=parseSqliteTimestamp(row.last_user_input_time);
      const lastUserInputTime=Number.isFinite(parsed.lastUserInputTime)?parsed.lastUserInputTime:sqlInputTime;
      const sqlUserIdx=Number.isSafeInteger(row.last_user_input_step_index)&&row.last_user_input_step_index>=0?row.last_user_input_step_index:null;
      const lastUserInputStepIndex=sqlUserIdx??parsed.lastUserInputStepIndex;
      const sqlParent=typeof row.parent_conversation_id==='string'&&UUID_RE.test(row.parent_conversation_id)?row.parent_conversation_id:null;
      const parentId=sqlParent??parentMap.get(id)??parsed.parentId??null;
      const sqlDepth=Number.isSafeInteger(row.nesting_depth)&&row.nesting_depth>=0?row.nesting_depth:0;
      const depth=Math.max(sqlDepth,parsed.depth??0);
      const stepCount=Math.max(Number(row.step_count??0)||0,parsed.stepCount??0);
      const title=String(row.title??'').split('\n')[0].trim().slice(0,120)||parsed.title;
      out.push({
        id,
        title,
        status:String(row.status??''),
        lastModified,
        stepCount,
        reason:parsed.reason,
        depth,
        parentId,
        rootId:parsed.rootId,
        lastUserInputStepIndex,
        lastUserInputTime,
        waitingStepCount:0,
        notFullyIdle:Boolean(row.not_fully_idle)||parsed.notFullyIdle,
        hasActiveChildren:parsed.hasActiveChildren,
        hasRunningSubagents:parsed.hasRunningSubagents,
        killed:Boolean(row.killed)||parsed.killed,
        interrupted:parsed.interrupted
      });
    }
    return out;
  }finally{
    try{db?.close();}catch{}
  }
}

export async function readTaskEnd(row,{conversationsRoot=DEFAULT_DESKTOP_CONVERSATIONS_ROOT}={}){
  if(!fullyIdle(row)||!Number.isSafeInteger(row.lastUserInputStepIndex))return null;
  const file=await conversationDatabase(row.id,conversationsRoot);
  let db;
  try{
    db=openReadOnlySqlite(file);
    const exRow=db.prepare('SELECT CASE WHEN length(data)<=131072 THEN hex(data) ELSE NULL END AS data FROM executor_metadata ORDER BY idx DESC LIMIT 1').get();
    const raw=exRow?.data;if(typeof raw!=='string'||raw.length>262144)return null;
    const execution=executorMetadata(Buffer.from(raw,'hex'));
    if(!execution||execution.lastStepIndex<=row.lastUserInputStepIndex||execution.lastStepIndex>=row.stepCount)return null;
    const user=row.lastUserInputStepIndex,last=execution.lastStepIndex;
    // Include at most one unfinished middle step as a rejection sentinel. This
    // stays bounded even for long conversations and never reads step_payload.
    const query=`SELECT idx,step_type,status,CASE WHEN idx IN (${user},${last}) AND length(metadata)<=65536 THEN hex(metadata) ELSE NULL END AS metadata FROM steps WHERE idx=${user} OR idx>=${last} OR idx=(SELECT idx FROM steps WHERE idx>${user} AND idx<${last} AND (status IS NULL OR status NOT IN (3,4,5,6,7,12)) LIMIT 1) ORDER BY idx LIMIT 67`;
    const steps=db.prepare(query).all();
    return verifiedTaskEnd(row,execution,steps);
  }finally{
    try{db?.close();}catch{}
  }
}
