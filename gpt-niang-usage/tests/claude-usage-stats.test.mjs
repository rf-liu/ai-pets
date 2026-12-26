import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  USAGE_CACHE_FILENAME,
  USAGE_SCAN_INTERVAL_MS,
  USAGE_STATS_FILENAME,
  canonicalizeClaudeModel,
  scanClaudeUsage
} from '../runtime/claude-usage-stats.mjs';

const SAMPLE_PRICING={
  'claude-opus-5-5':{
    input_cost_per_token:0.000004,
    output_cost_per_token:0.00002,
    cache_read_input_token_cost:0.0000002,
    cache_creation_input_token_cost:0.000005,
    mode:'chat'
  },
  'claude-sonnet-4-5':{
    input_cost_per_token:0.000003,
    output_cost_per_token:0.000015,
    cache_read_input_token_cost:0.0000003,
    cache_creation_input_token_cost:0.00000375,
    mode:'chat'
  }
};

const mockFetch=(payload,calls=[])=>async(url,init)=>{
  calls.push({url,init});
  return {ok:true,status:200,text:async()=>JSON.stringify(payload)};
};

function makeAssistantLine({
  ts,
  msgId='msg_01',
  requestId='req_01',
  model='claude-opus-5-5',
  input=100,
  cacheRead=1000,
  cacheWrite=500,
  cacheWrite1h=0,
  output=50,
  stopReason=null
}){
  const cacheCreation=cacheWrite1h>0
    ?{ephemeral_5m_input_tokens:Math.max(0,cacheWrite-cacheWrite1h),ephemeral_1h_input_tokens:cacheWrite1h}
    :undefined;
  return JSON.stringify({
    type:'assistant',
    timestamp:new Date(ts).toISOString(),
    ...(requestId?{requestId}:{}),
    message:{
      id:msgId,
      model,
      ...(stopReason!==null?{stop_reason:stopReason}:{}),
      usage:{
        input_tokens:input,
        cache_read_input_tokens:cacheRead,
        cache_creation_input_tokens:cacheWrite,
        ...(cacheCreation?{cache_creation:cacheCreation}:{}),
        output_tokens:output
      }
    }
  })+'\n';
}

function makeWorkspace(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pet-claude-usage-'));
  const dataDir=path.join(root,'data');
  const projectsRoot=path.join(root,'projects');
  const coworkRoot=path.join(root,'cowork');
  fs.mkdirSync(dataDir,{recursive:true});
  fs.mkdirSync(projectsRoot,{recursive:true});
  fs.mkdirSync(coworkRoot,{recursive:true});
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {root,dataDir,projectsRoot,coworkRoot};
}

test('canonicalizeClaudeModel formats Claude names cleanly and skips synthetic placeholders',()=>{
  assert.deepEqual(canonicalizeClaudeModel('claude-opus-5-5'),{modelId:'claude-opus-5-5',displayName:'Claude Opus 5.5'});
  assert.deepEqual(canonicalizeClaudeModel('claude-sonnet-4-5-20250929'),{modelId:'claude-sonnet-4-5-20250929',displayName:'Claude Sonnet 4.5'});
  assert.deepEqual(canonicalizeClaudeModel('claude-fable-5-2'),{modelId:'claude-fable-5-2',displayName:'Claude Fable 5.2'});
  assert.equal(canonicalizeClaudeModel('<synthetic>'),null);
});

test('deduplicates streaming chunks by message.id across single and incremental byte-offset scans',async t=>{
  const {dataDir,projectsRoot,coworkRoot}=makeWorkspace(t);
  const now=new Date(2026,11,4,15,0,0).getTime();
  const sessDir=path.join(projectsRoot,'proj-a','subagents');
  fs.mkdirSync(sessDir,{recursive:true});
  const file=path.join(sessDir,'agent-1.jsonl');

  // Chunk 1 has no requestId and partial output=2; Chunk 2 has same msgId with final output=271; Chunk 3 is duplicate.
  const initialContent=
    JSON.stringify({type:'user',timestamp:new Date(now-5000).toISOString(),message:{content:'hello'}})+'\n'+
    makeAssistantLine({ts:now-4000,msgId:'msg_a',requestId:null,input:10,cacheRead:1000,cacheWrite:500,output:2})+
    makeAssistantLine({ts:now-3000,msgId:'msg_a',requestId:'req_a',input:10,cacheRead:1000,cacheWrite:500,output:271})+
    makeAssistantLine({ts:now-2000,msgId:'msg_a',requestId:'req_a',input:10,cacheRead:1000,cacheWrite:500,output:271})+
    // Second message starts with output=10 before scan 1 ends.
    makeAssistantLine({ts:now-1000,msgId:'msg_b',requestId:'req_b',input:20,cacheRead:2000,cacheWrite:0,output:10});
  fs.writeFileSync(file,initialContent,'utf8');
  fs.utimesSync(file,new Date(now-1000),new Date(now-1000));

  const first=await scanClaudeUsage({
    dataDir,now,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(first.scanned,true);
  assert.equal(first.summary.today.calls,2);
  // msg_a: 10+1000+500+271=1781; msg_b: 20+2000+0+10=2030 => 3811
  assert.equal(first.summary.today.totalTokens,3811);
  assert.equal(first.summary.today.outputTokens,281);

  // Append final chunk of msg_b (output grows 10 -> 400) + a brand new msg_c (100+0+0+50=150) + an unpriced future model.
  const later=now+60*1000;
  fs.appendFileSync(file,
    makeAssistantLine({ts:later-200,msgId:'msg_b',requestId:'req_b',input:20,cacheRead:2000,cacheWrite:0,output:400})+
    makeAssistantLine({ts:later-100,msgId:'msg_c',requestId:'req_c',model:'claude-quantum-9',input:100,cacheRead:0,cacheWrite:0,output:50})
  ,'utf8');
  fs.utimesSync(file,new Date(later-100),new Date(later-100));

  // Within 1h, auto scan (force=false) skips reading files.
  let readCalled=false;
  const throttled=await scanClaudeUsage({
    dataDir,now:later,force:false,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING),
    readFileIncremental:()=>{readCalled=true;throw new Error('must not read');}
  });
  assert.equal(throttled.scanned,false);
  assert.equal(readCalled,false);

  // Manual force scan picks up ONLY delta for msg_b (+390 output, NOT an extra call!) plus msg_c (+150 tokens, +1 call).
  const second=await scanClaudeUsage({
    dataDir,now:later,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(second.summary.today.calls,3);
  assert.equal(second.summary.today.totalTokens,3811+390+150);
  const opus=second.summary.today.models.find(m=>m.modelId==='claude-opus-5-5');
  const quantum=second.summary.today.models.find(m=>m.modelId==='claude-quantum-9');
  assert.equal(opus.calls,2);
  assert.equal(opus.outputTokens,271+400);
  assert.equal(opus.priceKnown,true);
  assert.ok(quantum);
  assert.equal(quantum.priceKnown,false);
  assert.equal(quantum.estimatedCostUsd,null);
  assert.equal(second.summary.today.hasUnknownPrice,true);

  // Unchanged follow-up scan opens 0 files and does not rewrite cache.
  const cachePath=path.join(dataDir,USAGE_CACHE_FILENAME);
  const cacheBefore=fs.readFileSync(cachePath);
  const third=await scanClaudeUsage({
    dataDir,now:later+1000,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(third.summary.scan.dbFilesOpened,0);
  assert.equal(third.summary.scan.dbFilesSkipped,1);
  assert.deepEqual(fs.readFileSync(cachePath),cacheBefore);
});

test('splits 1/3/7/30-day windows across Code + Cowork roots and skips files older than 31 days',async t=>{
  const {dataDir,projectsRoot,coworkRoot}=makeWorkspace(t);
  const today=new Date(2026,11,4,14,0,0).getTime();
  const d2=new Date(2026,11,2,14,0,0).getTime();
  const d5=new Date(2026,10,29,14,0,0).getTime();
  const d15=new Date(2026,10,19,14,0,0).getTime();
  const d40=new Date(2026,9,25,14,0,0).getTime();

  const fCode=path.join(projectsRoot,'code.jsonl');
  fs.writeFileSync(fCode,
    makeAssistantLine({ts:d2,msgId:'m1',input:1000,cacheRead:0,cacheWrite:0,output:100})+
    makeAssistantLine({ts:today-1000,msgId:'m2',input:2000,cacheRead:0,cacheWrite:0,output:200})
  );
  fs.utimesSync(fCode,new Date(today-1000),new Date(today-1000));

  // Cowork session with date-pinned model ID matches claude-sonnet-4-5 pricing!
  const fCowork=path.join(coworkRoot,'cowork.jsonl');
  fs.writeFileSync(fCowork,
    makeAssistantLine({ts:d5,msgId:'m3',model:'claude-sonnet-4-5-20250929',input:3000,cacheRead:0,cacheWrite:0,output:300})
  );
  fs.utimesSync(fCowork,new Date(d5),new Date(d5));

  const f15=path.join(projectsRoot,'mid.jsonl');
  fs.writeFileSync(f15,makeAssistantLine({ts:d15,msgId:'m4',input:4000,cacheRead:0,cacheWrite:0,output:400}));
  fs.utimesSync(f15,new Date(d15),new Date(d15));

  const f40=path.join(projectsRoot,'old.jsonl');
  fs.writeFileSync(f40,makeAssistantLine({ts:d40,msgId:'m5',input:999999,cacheRead:0,cacheWrite:0,output:1}));
  fs.utimesSync(f40,new Date(d40),new Date(d40));

  const res=await scanClaudeUsage({
    dataDir,now:today,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(res.summary.scan.dbFilesOpened,3);
  assert.equal(res.summary.scan.dbFilesSkipped,1);
  assert.equal(res.summary.today.totalTokens,2200);
  assert.equal(res.summary.last3Days.totalTokens,2200+1100);
  assert.equal(res.summary.last7Days.totalTokens,2200+1100+3300);
  assert.equal(res.summary.last30Days.totalTokens,2200+1100+3300+4400);
  const sonnet=res.summary.last7Days.models.find(m=>m.modelId==='claude-sonnet-4-5-20250929');
  assert.ok(sonnet);
  assert.equal(sonnet.displayName,'Claude Sonnet 4.5');
  assert.equal(sonnet.priceKnown,true);
});

test('claude-watch stdio worker serves usageStats and refreshUsage without ever querying Claude quota',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pet-claude-watch-'));
  const source=fileURLToPath(new URL('../',import.meta.url));
  fs.cpSync(path.join(source,'runtime'),path.join(root,'runtime'),{recursive:true});
  fs.cpSync(path.join(source,'.codex-plugin'),path.join(root,'.codex-plugin'),{recursive:true});
  const dataDir=path.join(root,'data');
  fs.mkdirSync(dataDir,{recursive:true});
  const nowDate=new Date();
  const todayDate=`${nowDate.getFullYear()}-${String(nowDate.getMonth()+1).padStart(2,'0')}-${String(nowDate.getDate()).padStart(2,'0')}`;
  const period=totalTokens=>({totalTokens,inputTokens:totalTokens,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0,responseOutputTokens:0,thinkingOutputTokens:0,calls:1,estimatedCostUsd:0.01,hasUnknownPrice:false,topModels:[],models:[]});
  const cached={version:3,updatedAt:nowDate.getTime(),todayDate,disclaimer:'test',pricingUpdatedAt:nowDate.getTime(),pricingSource:'litellm',pricingStale:false,today:period(1234),last3Days:period(1234),last7Days:period(1234),last30Days:period(1234)};
  fs.writeFileSync(path.join(dataDir,USAGE_STATS_FILENAME),JSON.stringify(cached));
  // Fail loudly if claude-usage.mjs readUsage is ever invoked.
  fs.writeFileSync(path.join(root,'runtime/claude-usage.mjs'),`
    export {atomicJson} from './usage.mjs';
    export const resolveCodexExecutable=v=>v;
    export async function readUsage(){throw new Error('Claude quota must never be queried');}
  `);
  fs.writeFileSync(path.join(root,'runtime/claude-usage-stats.mjs'),`
    import fs from 'node:fs'; import path from 'node:path'; import {fileURLToPath} from 'node:url';
    export const USAGE_CACHE_VERSION=3;
    export const USAGE_SCAN_INTERVAL_MS=${USAGE_SCAN_INTERVAL_MS};
    export function loadSavedUsageStats(dir){return JSON.parse(fs.readFileSync(path.join(dir,'usage-stats.json'),'utf8'));}
    if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
      process.stdout.write(JSON.stringify({scanned:true,summary:{...${JSON.stringify(cached)},updatedAt:Date.now(),today:{...${JSON.stringify(cached.today)},totalTokens:7777}}})+'\\n');
    }
  `);
  const config=path.join(root,'config.json');
  fs.writeFileSync(config,JSON.stringify({dataDir,codexPath:process.execPath}));
  const child=spawn(process.execPath,[path.join(root,'runtime/claude-watch.mjs'),config,String(process.pid),'--inherit-stop'],{
    env:{...process.env,AI_PETS_GUI_STDIO:'1'},stdio:['pipe','pipe','pipe']
  });
  const messages=[];let buf='',errs='',exited=false;
  child.stdout.on('data',b=>{buf+=b;let i;while((i=buf.indexOf('\n'))>=0){messages.push(JSON.parse(buf.slice(0,i)));buf=buf.slice(i+1);}});
  child.stderr.on('data',b=>{errs+=b;});
  const exit=new Promise(r=>child.on('exit',()=> {exited=true;r();}));
  const wait=async fn=>{for(let i=0;i<200;i++){if(fn())return;if(exited)throw new Error(errs||'exited');await new Promise(r=>setTimeout(r,20));}throw new Error(errs||'timeout');};
  t.after(async()=>{if(!exited){child.stdin.end();await exit;}fs.rmSync(root,{recursive:true,force:true});});

  await wait(()=>messages.some(m=>m.type==='usageStats'&&m.stats.today.totalTokens===1234));
  // Quota refresh message must be ignored (no snapshot, no error).
  child.stdin.write(JSON.stringify({type:'refresh'})+'\n');
  await new Promise(r=>setTimeout(r,150));
  assert.equal(messages.some(m=>m.type==='snapshot'||m.type==='error'),false);

  // refreshUsage triggers immediate scan.
  child.stdin.write(JSON.stringify({type:'refreshUsage'})+'\n');
  await wait(()=>messages.some(m=>m.type==='usageStats'&&m.stats.today.totalTokens===7777));
  assert.equal(messages.some(m=>m.type==='snapshot'),false);
});

test('deduplicates forked Claude sessions globally across files and bills 1h ephemeral cache writes at 1.6x 5m rate',async t=>{
  const {dataDir,projectsRoot,coworkRoot}=makeWorkspace(t);
  const now=new Date(2026,11,26,12,0,0).getTime();
  const projDir=path.join(projectsRoot,'-Users-yun-project');
  const wfDir=path.join(projDir,'parent-session','subagents','workflows','wf_1');
  const tmpDir=path.join(projectsRoot,'-private-tmp-claude-501-scratchpad');
  fs.mkdirSync(wfDir,{recursive:true});
  fs.mkdirSync(tmpDir,{recursive:true});

  // Parent session has msg_shared (with 1h cache write = 1,000,000 tokens -> $8.00 at Opus 5.5 2x input!)
  // and a non-assistant line carrying a decoy usage payload that MUST be ignored.
  const sharedLine=makeAssistantLine({
    ts:now-60000,msgId:'msg_shared',requestId:'req_shared',model:'claude-opus-5-5',
    input:0,cacheRead:0,cacheWrite:1000000,cacheWrite1h:1000000,output:0,stopReason:'end_turn'
  });
  const decoyProgress=JSON.stringify({
    type:'progress',timestamp:new Date(now-55000).toISOString(),
    message:{id:'msg_decoy',model:'claude-opus-5-5',usage:{input_tokens:999999,output_tokens:999999}}
  })+'\n';
  fs.writeFileSync(path.join(projDir,'parent.jsonl'),sharedLine+decoyProgress,'utf8');

  // Two forked sessions copy msg_shared (one even with a stale partial chunk) + 1 unique turn each.
  const stalePartialShared=makeAssistantLine({
    ts:now-60000,msgId:'msg_shared',requestId:null,model:'claude-opus-5-5',
    input:0,cacheRead:0,cacheWrite:1000000,cacheWrite1h:1000000,output:0,stopReason:null
  });
  // Fork 1 adds a mixed 5m (400k -> $2.00) + 1h (600k -> $4.80) cache write turn = $6.80.
  const fork1New=makeAssistantLine({
    ts:now-40000,msgId:'msg_fork1',requestId:'req_fork1',model:'claude-opus-5-5',
    input:0,cacheRead:0,cacheWrite:1000000,cacheWrite1h:600000,output:0,stopReason:'end_turn'
  });
  fs.writeFileSync(path.join(projDir,'fork-1.jsonl'),sharedLine+fork1New,'utf8');
  fs.writeFileSync(path.join(projDir,'fork-2.jsonl'),stalePartialShared,'utf8');

  // Workflow depth-6 subagent with short-lived message_start only (stop_reason=null, cacheRead=1M -> $0.20).
  const wfLine=makeAssistantLine({
    ts:now-30000,msgId:'msg_wf',requestId:null,model:'claude-opus-5-5',
    input:0,cacheRead:1000000,cacheWrite:0,cacheWrite1h:0,output:1,stopReason:null
  });
  fs.writeFileSync(path.join(wfDir,'agent-wf.jsonl'),wfLine,'utf8');

  // Scratchpad temporary workspace turn (in=100k -> $0.40, out=10k -> $0.20 => $0.60).
  const tmpLine=makeAssistantLine({
    ts:now-20000,msgId:'msg_tmp',requestId:'req_tmp',model:'claude-opus-5-5',
    input:100000,cacheRead:0,cacheWrite:0,cacheWrite1h:0,output:10000,stopReason:'end_turn'
  });
  fs.writeFileSync(path.join(tmpDir,'scratch.jsonl'),tmpLine,'utf8');

  const res=await scanClaudeUsage({
    dataDir,now,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });

  // Exactly 4 unique billable calls (msg_shared counted ONCE, decoy ignored, wf + scratchpad included!).
  assert.equal(res.summary.today.calls,4);
  assert.equal(res.summary.today.cacheWriteTokens,2000000);
  assert.equal(res.summary.today.cacheReadTokens,1000000);
  assert.equal(res.summary.today.inputTokens,100000);
  assert.equal(res.summary.today.outputTokens,10001);
  // Cost: msg_shared ($8.00) + msg_fork1 ($2.00 + $4.80 = $6.80) + msg_wf ($0.20 + $0.00002) + msg_tmp ($0.40 + $0.20 = $0.60) = $15.60002
  assert.equal(res.summary.today.estimatedCostUsd,15.60002);
});

test('handles incomplete trailing JSONL line, external file rewrite, and legacy v2 JSON cache upgrade',async t=>{
  const {dataDir,projectsRoot,coworkRoot}=makeWorkspace(t);
  const now=new Date(2026,11,26,14,0,0).getTime();
  // Seed obsolete v2 JSON cache + summary to verify automatic v3 backfill & cleanup.
  fs.writeFileSync(path.join(dataDir,'usage-stats-cache.json'),JSON.stringify({version:2,windowDays:30,labels:{},files:{}}));
  fs.writeFileSync(path.join(dataDir,USAGE_STATS_FILENAME),JSON.stringify({
    version:2,updatedAt:now-1000,todayDate:'2026-12-26',disclaimer:'old',
    today:{totalTokens:0,inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0,responseOutputTokens:0,thinkingOutputTokens:0,calls:0,estimatedCostUsd:0,hasUnknownPrice:false,topModels:[],models:[]},
    last3Days:{totalTokens:0,inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0,responseOutputTokens:0,thinkingOutputTokens:0,calls:0,estimatedCostUsd:0,hasUnknownPrice:false,topModels:[],models:[]},
    last7Days:{totalTokens:0,inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0,responseOutputTokens:0,thinkingOutputTokens:0,calls:0,estimatedCostUsd:0,hasUnknownPrice:false,topModels:[],models:[]},
    last30Days:{totalTokens:0,inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0,responseOutputTokens:0,thinkingOutputTokens:0,calls:0,estimatedCostUsd:0,hasUnknownPrice:false,topModels:[],models:[]}
  }));

  const file=path.join(projectsRoot,'active.jsonl');
  const line1=makeAssistantLine({ts:now-5000,msgId:'m_tail1',input:100,cacheRead:0,cacheWrite:0,output:20,stopReason:'end_turn'});
  const line2Full=makeAssistantLine({ts:now-4000,msgId:'m_tail2',input:200,cacheRead:0,cacheWrite:0,output:30,stopReason:'end_turn'});
  // Write line1 + a truncated half-line (no newline yet).
  fs.writeFileSync(file,line1+line2Full.slice(0,40),'utf8');
  fs.utimesSync(file,new Date(now-4000),new Date(now-4000));

  // Even with force=false within 1h, v2 -> v3 upgrade triggers backfill!
  const first=await scanClaudeUsage({
    dataDir,now,force:false,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(first.scanned,true);
  assert.equal(first.summary.today.calls,1);
  assert.equal(first.summary.today.totalTokens,120);
  assert.equal(fs.existsSync(path.join(dataDir,'usage-stats-cache.json')),false,'legacy v2 JSON cache removed');

  // Complete line2 + newline -> next scan resumes right at line2 start (not skipping it!).
  fs.appendFileSync(file,line2Full.slice(40),'utf8');
  fs.utimesSync(file,new Date(now-1000),new Date(now-1000));
  const second=await scanClaudeUsage({
    dataDir,now:now+1000,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(second.summary.today.calls,2);
  assert.equal(second.summary.today.totalTokens,120+230);

  // External in-place rewrite (same or larger size, different prefix bytes) -> tail fingerprint detects rewrite without double-counting m_tail1/m_tail2.
  const line3=makeAssistantLine({ts:now+2000,msgId:'m_tail3',input:300,cacheRead:0,cacheWrite:0,output:40,stopReason:'end_turn'});
  fs.writeFileSync(file,JSON.stringify({type:'system',note:'rewritten-prefix-padding-0123456789'})+'\n'+line1+line2Full+line3,'utf8');
  fs.utimesSync(file,new Date(now+2000),new Date(now+2000));
  const third=await scanClaudeUsage({
    dataDir,now:now+3000,force:true,roots:[projectsRoot,coworkRoot],fetchImpl:mockFetch(SAMPLE_PRICING)
  });
  assert.equal(third.summary.today.calls,3);
  assert.equal(third.summary.today.totalTokens,120+230+340);
});
