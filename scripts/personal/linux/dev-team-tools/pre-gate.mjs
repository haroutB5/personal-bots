#!/usr/bin/env node
// The cheap checks that used to end a gate run after ten minutes, in under a minute and
// all at once: the ledgers, the planner's own tests, the always-run server guards, the
// tests this release changed, and the machine itself. Every failure is reported, not
// only the first. The gate collector runs it before any gate; to run it by hand:
//   heavy-job.sh --label pre-gate -- node pre-gate.mjs --repo-root DIR [--base SHA]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {diffPaths,gateScopeModule,git,liveReleaseSha,resolveCommit} from './gate-common.mjs';

const GUARD_TOKEN=/^src\/\S+\.test\.ts$/;
const LANES=4;
// The changed tests get what is left of the minute; the gate runs every one of them.
const MAX_CHANGED=12,CHANGED_SECONDS=20;
const PLANNER_TESTS=['golden-selection','gate-scope','gate-defs','release-tools-select'];
const CHANGED_TESTS=[
  {id:'server',cwd:'apps/server',match:/^apps\/server\/src\/(?:personal|auth|mcp|persistence|preview|workspace|assets|orchestration-v2|peer\/handoff|cloud|provider|process).*\.test\.tsx?$/,command:'NODE_ENV=test node ../../scripts/personal/node/server-test-lane.mjs all'},
  {id:'web',cwd:'apps/web',match:/^apps\/web\/src\/(?:features\/personal\/.*|authBootstrap|components\/chat\/providerIconUtils|lib\/backgroundActivityReporter)\.test\.tsx?$/,command:'NODE_ENV=test vp test run --project unit'},
  {id:'mobile',cwd:'apps/hbots-mobile',match:/^apps\/hbots-mobile\/.*\.test\.tsx?$/,command:'NODE_ENV=test vp test run'},
  {id:'packages',cwd:'.',match:/^packages\/(?:contracts|shared|client-runtime)\/.*\.test\.tsx?$/,command:'NODE_ENV=test vp test run'},
  {id:'personal-client',cwd:'packages/personal-client',match:/^packages\/personal-client\/.*\.test\.tsx?$/,command:'NODE_ENV=test vp test run --no-isolate'},
];

/** What about this machine would fail the gates later. */
export function environmentProblems({tempBase='/tmp',plans=[],needMb=1024}={}) {
  const problems=[],planned=(id)=>plans.some(p=>p.id===id&&p.mode!=='skip'&&p.mode!=='deferred');
  const real=(()=>{try{return fs.realpathSync(tempBase)}catch{return null}})();
  if(!real)return [`the temp folder ${tempBase} does not exist`];
  // The app refuses to serve files from these, so 43 file tests fail there (1.68.19).
  if(/^\/(?:dev|proc|sys|run)(?:\/|$)/.test(real))problems.push(`the temp folder ${real} is under a system folder; the file-serving tests refuse it`);
  else {
    // A user quota does not show in the free space, so take the room for a moment (1.68.19).
    const probe=path.join(real,`hbots-gate-room-${process.pid}`);
    const r=spawnSync('fallocate',['-l',`${needMb}M`,probe],{encoding:'utf8'});
    try{fs.rmSync(probe,{force:true})}catch{}
    if(r.status!==0)problems.push(`no room for ${needMb} MB in ${real}: ${(r.stderr||r.error?.message||'').trim()}`);
  }
  if(planned('e2e')&&!fs.existsSync('/opt/brave-bin/brave')&&!process.env.HBOTS_E2E_BROWSER)problems.push('Brave is not installed (e2e needs it)');
  if(planned('hbots-mobile-kotlin')&&!process.env.ANDROID_HOME&&!fs.existsSync('/home/harout/Android/Sdk'))problems.push('no Android SDK (the Kotlin tests need it)');
  return problems;
}

/** The checks for one change, each `{id, cwd, command}`. A check whose files the tree lacks is left out. */
export function preGateChecks({repo,changedPaths,guardCommand,plans=[],secondsOf={}}) {
  const has=(rel)=>fs.existsSync(path.join(repo,rel)),checks=[];
  const parity='scripts/personal/parity/parity-matrix.mjs';
  if(has(parity)&&has('scripts/personal/parity/parity.json'))checks.push({id:'parity',cwd:'.',command:`node ${parity} . --ref HEAD --android-ref HEAD --client-ref HEAD --check --compare scripts/personal/parity/parity.json`});
  if(!plans.length||plans.some(p=>p.id==='release-tools'&&p.mode!=='skip'))
    for(const name of PLANNER_TESTS){const file=`scripts/personal/linux/hbots-release/tests/${name}.test.mjs`;if(has(file))checks.push({id:name,cwd:'.',command:`node --test ${file}`})}
  const guards=(guardCommand??'').split(/\s+/).filter(t=>GUARD_TOKEN.test(t));
  if(guards.length&&guardCommand.includes('{args}'))checks.push({id:'server guards',cwd:'apps/server',command:guardCommand.replace('{args}','')});
  const notes=[];
  for(const group of CHANGED_TESTS){
    const files=changedPaths.filter(f=>group.match.test(f)&&has(f)).map(f=>path.posix.relative(group.cwd,f)).filter(f=>!guards.includes(f)&&/^[\w@+./-]+$/.test(f));
    if(!files.length||!has(`${group.cwd}/package.json`))continue;
    // Quickest first, by an earlier run's time or the file's size: with a large change they
    // say the most in the time there is.
    const cost=(f)=>secondsOf[f]??Math.min(5,fs.statSync(path.join(repo,group.cwd,f)).size/20_000);
    let spent=0;
    const chosen=files.map(f=>[f,cost(f)]).sort((a,b)=>a[1]-b[1]||(a[0]<b[0]?-1:1)).filter(([,s],i)=>i===0||(i<MAX_CHANGED&&(spent+=s)<=CHANGED_SECONDS)).map(([f])=>f);
    if(chosen.length<files.length)notes.push(`${files.length-chosen.length} more changed ${group.id} tests run in the gate only`);
    checks.push({id:`changed ${group.id} tests (${chosen.length})`,cwd:group.cwd,command:`${group.command} ${chosen.join(' ')}`});
  }
  return {checks,notes};
}

/**
 * Runs every check, a few at a time, and resolves to `{ok, seconds, results}`; each
 * result is `{id, ok, seconds, log, detail}`. `envOf(cwd, tmp)` builds a check's environment.
 */
export async function runPreGate({repo,changedPaths,guardCommand,plans,logDir,envOf,tempBase='/tmp',secondsOf,log=console.log,onChild=()=>{},maxMs=180_000}) {
  const t0=Date.now(),results=[];
  const problems=environmentProblems({tempBase,plans});
  results.push({id:'machine',ok:problems.length===0,seconds:(Date.now()-t0)/1000,detail:problems.join('; ')});
  const {checks,notes}=preGateChecks({repo,changedPaths,guardCommand,plans,secondsOf});
  for(const note of notes)log(`pre-gate: ${note}`);
  const usable=!/system folder|does not exist/.test(problems.join());
  const one=(check)=>new Promise((resolve)=>{
    const started=Date.now(),file=path.join(logDir,`pre-gate-${check.id.replace(/[^a-z0-9]+/gi,'-').replace(/-$/,'')}.log`);
    const tmp=fs.mkdtempSync(path.join(tempBase,'hbots-gate-')),fd=fs.openSync(file,'w'),cwd=path.join(repo,check.cwd);
    const child=spawn('bash',['-o','pipefail','-c',check.command],{cwd,env:envOf(cwd,tmp),detached:true,stdio:['ignore',fd,fd]});
    fs.closeSync(fd);
    let late=false;
    const timer=setTimeout(()=>{late=true;try{process.kill(-child.pid,'SIGKILL')}catch{}},maxMs);
    const drop=onChild(child);
    let settled=false;
    const finish=(code)=>{
      if(settled)return;settled=true;clearTimeout(timer);drop?.();
      try{fs.rmSync(tmp,{recursive:true,force:true})}catch{}
      const text=fs.readFileSync(file,'utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'');
      const first=text.split('\n').map(l=>l.trim()).find(l=>/^(?:✖ (?!failing)|not ok|FAIL|AssertionError|Error:|.*(?:is out of date|differs))/.test(l));
      resolve({id:check.id,ok:code===0,seconds:(Date.now()-started)/1000,log:file,detail:code===0?'':late?`no end after ${maxMs/1000} s`:(first??`exit ${code}`).slice(0,240)});
    };
    child.once('error',()=>finish(1));child.once('exit',(code)=>finish(code??1));
  });
  const queue=usable?[...checks]:[];
  // The slow ones first, so the minute is not spent waiting for one last check.
  queue.sort((a,b)=>rank(a)-rank(b));
  await Promise.all(Array.from({length:LANES},async()=>{while(queue.length)results.push(await one(queue.shift()))}));
  const ok=results.every(r=>r.ok);
  return {ok,seconds:(Date.now()-t0)/1000,results};
}
// bundle-scan builds the phone bundle, about 45 s.
const rank=(check)=>['gate-scope','server guards'].includes(check.id)||check.command.includes('bundle-scan')?0:1;
export const preGateLines=(run)=>[
  `pre-gate: ${run.ok?'PASS':'FAIL'} (${run.seconds.toFixed(0)} s, ${run.results.length} checks)`,
  ...run.results.map(r=>`  ${r.ok?'PASS':'FAIL'} ${r.id} (${r.seconds.toFixed(0)} s)${r.ok?'':`: ${r.detail}${r.log?`; log ${r.log}`:''}`}`),
];

const main=async()=>{
  const {values:v}=parseArgs({options:{'repo-root':{type:'string'},base:{type:'string'},'releases-dir':{type:'string'},'log-dir':{type:'string'}}});
  const repo=path.resolve(v['repo-root']??process.cwd()),sha=git(repo,'rev-parse','HEAD');
  const base=resolveCommit(repo,v.base??liveReleaseSha(v['releases-dir']??path.join(os.homedir(),'.personal-bots/releases')));
  if(!base)throw new Error('no base commit: pass --base SHA');
  const scope=gateScopeModule(repo),changedPaths=diffPaths(repo,base,sha);
  const planned=scope.planChecks(changedPaths,{reader:scope.gitReader(repo,sha)});
  const defs=JSON.parse(fs.readFileSync(path.join(repo,'scripts/personal/node/gates-linux.scoped.json'),'utf8'));
  const logDir=v['log-dir']??fs.mkdtempSync(path.join(os.tmpdir(),'hbots-pre-gate-'));fs.mkdirSync(logDir,{recursive:true});
  const envOf=(cwd,tmp)=>({...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(?:T3CODE_|PERSONAL_|DSH_|PB_SECRET_|GATE_|NODE_ENV$)/.test(k))),PATH:`${cwd}/node_modules/.bin:${repo}/node_modules/.bin:${process.env.PATH}`,NO_COLOR:'1',TMPDIR:tmp});
  const run=await runPreGate({repo,changedPaths,guardCommand:defs.find(d=>d.id==='server-tests')?.commands?.[0],plans:planned.plans,logDir,envOf,tempBase:process.env.GATE_TEMP_BASE||'/tmp'});
  if(planned.error){run.ok=false;run.results.unshift({id:'planner',ok:false,seconds:0,detail:`unmapped paths: ${planned.paths.join(', ')}`})}
  console.log(preGateLines(run).join('\n'));
  process.exitCode=run.ok?0:1;
};
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))main().catch(e=>{console.error(`FAIL: ${e.message}`);process.exitCode=2});
