#!/usr/bin/env node
// The laptop half of the CI worker: sends one commit to the worker machine, has the server
// gates run there in a sandbox (ci-sandbox.mjs), pulls the result and decides what it is worth.
//
//   node ci-remote.mjs run --commit SHA [--repo-root DIR] [--gates server-tests,server-tsc]
//        [--out DIR] [--against gate-evidence.json]
//        (--against runs the commands that evidence recorded and compares the counts)
//   node ci-remote.mjs status | enable [--host NAME] | disable
//
// `run` exits 0 for a proven pass, 1 for a proven failure and 75 when the remote run proves
// nothing: run the gate locally. Shadow is the only mode: the collector also runs everything
// locally, the local result is the only one in the evidence, and the comparison is written
// to gate-remote.json beside the gate logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {LOG_NAME,REMOTE_GATES,RECIPE,WORKER_FILES,depsKeyOf,folderHash,installInputs,run,sha256,sha256File,signatureHolds} from './ci-common.mjs';
import {gateScopeModule} from './gate-common.mjs';
import {readFileResults} from './gate-retry.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
export const EXIT={pass:0,fail:1,unusable:75};
const HEARTBEAT_MS=60_000,POLL_MS=4000;
export const LIMITS={
  // The most the job may take, what stays free for Matchday, and the least worth starting with.
  memoryMb:9216,reserveMb:1200,minMemoryMb:4096,swapMb:2048,
  // 14 of 20 threads, and only when nothing else wants them (CPUWeight=idle).
  cpuPercent:1400,lanes:7,
  tmpMb:3072,
  // Free memory on the machine below this twice in a row ends the job.
  floorMb:700,
};
const JOB_MEM_MB={'server-tests':1900,'server-tsc':3000};
const BROWSERS='/home/harout/Claude/AI/dev-team/tools/pw-browsers';

// ---- Switch ------------------------------------------------------------------------------
// Beside the heavy-job locks, like the result store, so a test run with its own
// HEAVY_JOB_BASE never finds the real worker. No file means off.
export const configFile=()=>process.env.GATE_REMOTE_CONFIG||path.join(path.dirname(process.env.HEAVY_JOB_BASE||'/home/harout/.personal-bots/run/omarchy-heavy'),'ci-remote.json');
export function readConfig(file=configFile()) {
  let c;
  try{c=JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){return {mode:'off',why:e.code==='ENOENT'?'not switched on':`cannot read ${file}`}}
  const mode=process.env.GATE_REMOTE||c.mode;
  if(mode==='off')return {...c,mode:'off',why:'switched off'};
  // A remote result that counts needs its own review first, so there is nothing else to choose.
  if(mode!=='shadow')return {...c,mode:'off',why:`mode ${mode} does not exist; only shadow does`};
  if(!c.connect&&!/^[A-Za-z0-9][\w.-]*$/.test(c.host??''))return {...c,mode:'off',why:'no usable host name'};
  return {...c,mode};
}

// ---- Talking to the worker ----------------------------------------------------------------
// No agent, no forwarding, no shared connection: the worker gets nothing it could come back with.
const sshArgs=(host)=>['-T','-a','-x','-o','BatchMode=yes','-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o','ControlMaster=no','-o','ControlPath=none','-o','ConnectTimeout=8','-o','ServerAliveInterval=10','-o','ServerAliveCountMax=3',host];
export function connection(config) {
  // `connect` replaces ssh in the tests: a program that takes the remote command as its last argument.
  const [program,...args]=config.connect??['ssh',...sshArgs(config.host)];
  const remote=(command,options)=>run(program,[...args,command],options);
  const root=config.root??'$HOME/hbots-ci',node=config.node??`$HOME/.local/share/mise/installs/node/${process.version.slice(1)}/bin/node`;
  const files=WORKER_FILES.map(name=>[name,sha256File(path.join(here,name))]),bin=`${root}/bin/${sha256(JSON.stringify(files)).slice(0,16)}`;
  const fail=(what,r)=>new Error(`${what}: ${r.stderr.split('\n').filter(Boolean).at(-1)??`exit ${r.code}`}`);
  return {
    async sendCode() {
      const tar=spawn('tar',['-c','-C',here,...WORKER_FILES],{stdio:['ignore','pipe','ignore']});
      const r=await remote(`set -e; umask 077; mkdir -p "${bin}"; tar -x -C "${bin}"; cd "${bin}"; sha256sum ${WORKER_FILES.join(' ')}`,{input:tar.stdout,timeoutMs:40_000});
      if(r.code!==0)throw fail('the worker cannot be reached',r);
      const got=r.stdout.toString('utf8').trim().split('\n').map(l=>l.split(/\s+/)).map(([hash,name])=>[name,hash]);
      if(JSON.stringify(got)!==JSON.stringify(files))throw new Error('the worker did not keep the code it was sent');
    },
    async ask(action,args=[],options={}) {
      const r=await remote(`HBOTS_CI_ROOT="${root}" exec "${node}" "${bin}/ci-worker.mjs" ${[action,...args].join(' ')}`,{timeoutMs:30_000,...options});
      if(r.code!==0)throw fail(action,r);
      return JSON.parse(r.stdout.toString('utf8').trim().split('\n').at(-1));
    },
  };
}

// ---- The job -------------------------------------------------------------------------------
const gitOf=(repo)=>async(...args)=>{
  const r=await run('git',['-C',repo,...args],{timeoutMs:120_000});
  if(r.code!==0)throw new Error(`git ${args[0]} failed: ${r.stderr.slice(-200)}`);
  return r.stdout.toString('utf8');
};
/** This laptop's own ssh port, so every job proves that the sandbox cannot get back here. */
const laptopAddresses=()=>Object.entries(os.networkInterfaces()).filter(([name])=>!/^(?:lo|br-|veth|docker)/.test(name)).flatMap(([,list])=>list).filter(x=>!x.internal&&x.family==='IPv4').map(x=>`${x.address}:22`);

export async function makeSpec({repo,sha,jobs,config={},browsersDir=BROWSERS}) {
  const git=gitOf(repo);
  const commit=(await git('rev-parse','--verify',`${sha}^{commit}`)).trim(),tree=(await git('rev-parse',`${commit}^{tree}`)).trim();
  const pnpm=/^pnpm@(\d+\.\d+\.\d+)/.exec(JSON.parse(await git('show',`${commit}:package.json`)).packageManager??'')?.[1];
  if(!pnpm)throw new Error('package.json names no exact pnpm version');
  const nodeSha=sha256File(process.execPath),limits={...LIMITS,...config.limits};
  const inputs=installInputs(await git('ls-tree','-r','-z','--full-tree',commit),await git('show',`${commit}:pnpm-lock.yaml`));
  const stamp=new Date().toISOString().replace(/[^0-9]/g,'').slice(0,14);
  return {
    schema:1,id:`job-${stamp}-${commit.slice(0,12)}-${randomBytes(4).toString('hex')}`,nonce:randomBytes(16).toString('hex'),commit,tree,
    toolchain:{recipe:RECIPE,node:process.version,nodeSha,pnpm,browsers:folderHash(browsersDir),depsKey:depsKeyOf({inputs,nodeSha,pnpm})},
    jobs:jobs.map(j=>({gate:j.gate,index:j.index,cwd:j.cwd,commands:j.commands,memMb:JOB_MEM_MB[j.gate],...(j.gate==='server-tsc'?{env:{HBOTS_TYPECHECK:'shards'}}:{})})),
    limits,deadlineSeconds:config.deadlineSeconds??1500,
    escape:{read:config.escapeRead??[],connect:[...laptopAddresses(),...(config.escapeConnect??[])]},
    watchUnits:config.watchUnits??[],
  };
}

/** Sends the commit's own objects, less what the worker's last commit already had. */
async function sendCommit({repo,spec,worker,have}) {
  const git=gitOf(repo);
  let not=[];
  if(have===spec.commit)return 0;
  if(have)try{await git('cat-file','-e',`${have}^{tree}`);not=['--not',`${have}^{tree}`]}catch{}
  const objects=(await git('rev-list','--objects','--no-walk',spec.tree,...not)).split('\n').filter(Boolean).map(l=>l.split(' ')[0]);
  const pack=await run('git',['-C',repo,'pack-objects','--stdout','-q'],{input:`${[spec.commit,...objects].join('\n')}\n`,timeoutMs:180_000,maxBytes:1024**3});
  if(pack.code!==0)throw new Error(`git pack-objects failed: ${pack.stderr}`);
  const got=await worker.ask('receive',[spec.commit],{input:pack.stdout,timeoutMs:300_000});
  if(got.tree!==spec.tree)throw new Error(`the worker has tree ${got.tree}, not ${spec.tree}`);
  return pack.stdout.length;
}

const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));

/**
 * Starts a remote run. Resolves to `{spec, wait(), stop()}`; `wait` resolves to the verdict
 * and never rejects. Throws only before the job runs, with the reason in the message.
 */
export async function startRemote({repo,sha,jobs,config,out,browsersDir=config.browsersDir??BROWSERS,log=()=>{}}) {
  const timings={},timed=async(name,work)=>{const s=Date.now();try{return await work()}finally{timings[name]=(Date.now()-s)/1000}};
  if(!jobs.length)throw new Error('no job for the worker');
  const worker=connection(config);
  const [spec,ready]=await timed('preflight',()=>Promise.all([makeSpec({repo,sha,jobs,config,browsersDir}),worker.sendCode().then(()=>worker.ask('preflight'))]));
  const no=preflightProblem(ready,spec);
  if(no)throw new Error(no);
  if(!ready.browsers.includes(spec.toolchain.browsers))await timed('sendBrowser',()=>{
    const tar=spawn('tar',['-c','-C',browsersDir,'.'],{stdio:['ignore','pipe','ignore']});
    return worker.ask('browsers',[spec.toolchain.browsers],{input:tar.stdout,timeoutMs:600_000});
  });
  const sent=await timed('send',()=>sendCommit({repo,spec,worker,have:ready.head}));
  const key=randomBytes(32).toString('hex');
  const started=await worker.ask('start',[],{input:JSON.stringify({spec,key})});
  const t0=Date.now();
  log(`${spec.id} started on ${ready.host} (${(sent/2**20).toFixed(1)} MB sent, ${started.memoryMb} MB of memory, load ${ready.load})`);
  let stopped=false;
  const stop=async()=>{stopped=true;try{return (await worker.ask('stop',[spec.id])).stopped}catch{return false}};
  const unusable=(why)=>({verdict:'unusable',why,spec,timings,gates:{}});
  const watch=async()=>{
    let lastWord=Date.now(),phase='';
    for(;;){
      if(stopped)return 'it was stopped';
      if(Date.now()-t0>spec.deadlineSeconds*1000)return `not finished after ${spec.deadlineSeconds} s`;
      let s=null,error=null;
      try{s=await worker.ask('status',[spec.id])}catch(e){error=e.message}
      if(s){
        if(s.phase==='finished')return null;
        // Both times are the worker's own clock.
        if(s.now-s.at<HEARTBEAT_MS)lastWord=Date.now();
        if(!s.alive){
          // It may have finished between the two readings.
          await sleep(500);
          try{if((await worker.ask('status',[spec.id])).phase==='finished')return null}catch{}
          return `the job ended without a result (last seen: ${s.phase}, ${s.done} of ${s.total} jobs)`;
        }
        if(s.phase!==phase){phase=s.phase;log(`${spec.id}: ${phase} at ${s.seconds??0} s`)}
      }
      if(Date.now()-lastWord>(config.silenceMs??HEARTBEAT_MS))return `no sign of life for ${Math.round((Date.now()-lastWord)/1000)} s${error?` (${error})`:''}`;
      await sleep(config.pollMs??POLL_MS);
    }
  };
  // Many files in one connection: sshd turns some away when twenty come at once.
  const fetchFiles=async(names)=>{const got=await worker.ask('cat',[spec.id,...names],{timeoutMs:120_000});return names.map(name=>{if(typeof got[name]!=='string')throw new Error(`the worker did not send ${name}`);return Buffer.from(got[name],'base64')})};
  const pull=async()=>{
    const [bytes,sig]=await fetchFiles(['result.json','result.sig']);
    fs.mkdirSync(out,{recursive:true});
    fs.writeFileSync(path.join(out,'result.json'),bytes);
    // Nothing in the file is used, not even the names of its logs, before its signature holds.
    if(!signatureHolds(key,bytes,sig.toString('utf8').trim()))return unusable('the result is not signed with the key of this job');
    const result=JSON.parse(bytes.toString('utf8')),files=new Map();
    const names=result.jobs.flatMap(j=>[j.log,j.files]).filter(name=>LOG_NAME.test(name??''));
    if(names.length)for(const [i,data] of (await fetchFiles(names)).entries()){files.set(names[i],data);fs.writeFileSync(path.join(out,names[i]),data)}
    if(result.install?.cold)try{fs.writeFileSync(path.join(out,'install.log'),(await fetchFiles(['install.log']))[0])}catch{}
    return {...judge({spec,key,bytes,signature:sig.toString('utf8').trim(),files,out}),spec,timings,result};
  };
  const wait=async()=>{
    try{
      const why=await watch();
      timings.job=(Date.now()-t0)/1000;
      if(why){await stop();return unusable(why)}
      return await timed('pull',pull);
    }catch(e){await stop();return unusable(e.message)}
  };
  return {spec,wait,stop};
}

export function preflightProblem(p,spec) {
  if(p.recipe!==spec.toolchain.recipe)return 'the worker runs other code than it was sent';
  if(p.busy)return `the worker is busy with ${p.busy}`;
  if(p.nodeSha!==spec.toolchain.nodeSha)return `the worker's node ${p.node} is not the laptop's ${spec.toolchain.node}`;
  if(!/^bubblewrap \d/.test(p.bwrap??''))return 'the worker has no bubblewrap';
  if(!p.kernel?.available)return "the worker's kernel log cannot be read";
  if(p.kernel.lines.length)return `the worker's kernel reported an error: ${p.kernel.lines[0]}`;
  if(p.availMb-spec.limits.reserveMb<spec.limits.minMemoryMb)return `the worker has only ${p.availMb} MB free`;
  if(p.diskFreeGb<20)return `the worker's disk has only ${p.diskFreeGb} GB free`;
  return null;
}

/** The counts vitest printed, read the way the collector reads its own logs. */
export function countsOf(text) {
  const counts={passed:0,failed:0,skipped:0};
  for(const line of text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g,'').split('\n').filter(l=>/^\s*Tests\s/.test(l)))
    for(const k of Object.keys(counts))counts[k]+=Number(line.match(new RegExp(`(\\d+)\\s+${k}`))?.[1]??0);
  return counts;
}

/**
 * What a pulled result is worth: `pass` or `fail` when it proves that, otherwise `unusable`
 * with the reason. Everything is checked against what the laptop asked for and against the
 * bytes it pulled; the numbers are counted here, from the logs.
 */
export function judge({spec,key,bytes,signature,files,out}) {
  const no=(why)=>({verdict:'unusable',why,gates:{}});
  if(!signatureHolds(key,bytes,signature))return no('the result is not signed with the key of this job');
  let r;try{r=JSON.parse(bytes.toString('utf8'))}catch{return no('the result is not JSON')}
  if(r.schema!==1||r.id!==spec.id||r.nonce!==spec.nonce)return no('the result belongs to another job');
  if(r.abort)return no(`the worker gave up: ${r.abort}`);
  if(r.commit!==spec.commit||r.tree!==spec.tree)return no(`the worker ran tree ${r.tree}, not ${spec.tree}`);
  for(const name of Object.keys(spec.toolchain))if(r.toolchain?.[name]!==spec.toolchain[name])return no(`the worker used another ${name}`);
  if(!r.kernel?.available)return no("the worker's kernel log could not be read");
  if(r.kernel.lines.length)return no(`the worker's kernel reported an error: ${r.kernel.lines[0]}`);
  const checks=r.escape?.test??[];
  if(!checks.length||checks.some(x=>!x.held)||(r.install?.cold&&(!r.escape.install?.length||r.escape.install.some(x=>!x.held))))return no('the sandbox was not proven');
  const asked=new Map(spec.jobs.map(j=>[`${j.gate}.${j.index+1}`,j]));
  if(r.jobs?.length!==asked.size||new Set(r.jobs.map(j=>j.name)).size!==asked.size)return no(`${r.jobs?.length??0} of ${asked.size} jobs came back`);
  const gates={};
  for(const job of r.jobs){
    const want=asked.get(job.name);
    if(!want||JSON.stringify(job.commands.map(c=>c.command))!==JSON.stringify(want.commands))return no(`${job.name} is not a job that was asked for`);
    const log=files.get(job.log),lines=files.get(job.files);
    if(!log||!lines||sha256(log)!==job.logSha||sha256(lines)!==job.filesSha)return no(`the log of ${job.name} is not the one the worker signed`);
    if(job.dirty.length)return no(`${job.name} changed tracked files: ${job.dirty[0].split('\n')[0]}`);
    const g=gates[want.gate]??={exit:0,seconds:0,jobs:0,counts:{passed:0,failed:0,skipped:0},files:[]};
    g.jobs++;g.seconds=Math.max(g.seconds,job.startOffset+job.seconds);
    const exit=job.commands.find(c=>c.exit!==0)?.exit??0;
    if(exit)g.exit||=exit;
    if(want.gate==='server-tests'){
      const counts=countsOf(log.toString('utf8'));
      for(const k of Object.keys(counts))g.counts[k]+=counts[k];
      const read=readFileResults(path.join(out,job.files));
      // Without every file's own line, neither a pass nor a failure is known to be whole.
      if(!read.complete)return no(`${job.name} did not say which test files it finished`);
      g.files.push(...read.files);
    }
  }
  for(const gate of new Set(spec.jobs.map(j=>j.gate))){
    const g=gates[gate];
    if(gate!=='server-tests'){delete g.counts;delete g.files;g.pass=g.exit===0;continue}
    const failed=g.files.filter(f=>f.state==='failed');
    if((g.exit!==0)!==(failed.length>0)||(g.counts.failed>0&&!failed.length))return no('the exit code, the log and the test files disagree');
    if(g.exit===0&&g.counts.passed===0)return no('no test ran');
    g.pass=g.exit===0;g.failed=failed.map(f=>({file:f.file,error:f.error??null}));
  }
  return {verdict:Object.values(gates).every(g=>g.pass)?'pass':'fail',why:null,gates};
}

/** Remote against local for one gate: the same answer, the same counts and the same tests per file. */
export function compareGate(remote,local) {
  const differ=[];
  if(remote.pass!==local.pass)differ.push(`here ${local.pass?'PASS':'FAIL'}, on the worker ${remote.pass?'PASS':'FAIL'}`);
  if(remote.counts&&local.counts)for(const k of ['passed','failed','skipped'])if((remote.counts[k]??0)!==(local.counts[k]??0))differ.push(`${k}: here ${local.counts[k]??0}, on the worker ${remote.counts[k]??0}`);
  if(remote.files&&local.files?.length){
    const key=(f)=>JSON.stringify([f.state,f.tests.passed,f.tests.failed,f.tests.skipped]),a=new Map(local.files.map(f=>[f.file,key(f)])),b=new Map(remote.files.map(f=>[f.file,key(f)]));
    const files=[...new Set([...a.keys(),...b.keys()])].filter(f=>a.get(f)!==b.get(f)).sort();
    if(files.length)differ.push(`${files.length} test files: ${files.slice(0,8).join(', ')}`);
  }
  return {agree:differ.length===0,differ};
}

const summary=(v)=>({verdict:v.verdict,why:v.why??null,job:v.spec?.id??null,commit:v.spec?.commit??null,tree:v.spec?.tree??null,host:v.result?.host??null,
  timings:{...v.timings,worker:v.result?.timings??null},installCold:v.result?.install?.cold??null,peakMemMb:v.result?.peakMemMb??null,minAvailMb:v.result?.minAvailMb??null,services:v.result?.services??null,
  gates:Object.fromEntries(Object.entries(v.gates??{}).map(([id,{files,...g}])=>[id,{...g,...(files?{testFiles:files.length}:{})}]))});

/**
 * For the collector. Starts the remote run beside the local gates and compares at the end.
 * It never throws and has no way to change a gate: it returns lines to print and writes a file.
 */
export function shadow({repo,sha,jobs,logDir,config=readConfig(),log=console.log}) {
  if(config.mode!=='shadow'||!jobs.length)return null;
  const out=path.join(logDir,'remote'),say=(line)=>log(`worker (shadow): ${line}`);
  let handle=null,verdict=null,ended=false;
  const work=startRemote({repo,sha,jobs,config,out,log:say}).then(async(h)=>{handle=h;if(ended)await h.stop();return h.wait()})
    .catch(e=>({verdict:'unusable',why:e.message,gates:{},timings:{}})).then(v=>{verdict=v;return v});
  return {
    stop:()=>{ended=true;handle?.stop()},
    async finish(local,{waitMs=config.waitMs??60_000}={}) {
      try{
        if(!verdict){say(`the local gates are done; waiting up to ${Math.round(waitMs/1000)} s for the worker`);await Promise.race([work,new Promise(r=>setTimeout(r,waitMs).unref())])}
        if(!verdict){ended=true;await handle?.stop();verdict={verdict:'unusable',why:'it was slower than the local gates',gates:{},timings:{},spec:handle?.spec}}
        const v=verdict,compared={};
        for(const [id,g] of Object.entries(v.gates))if(local[id])compared[id]=compareGate(g,local[id]);
        const agree=v.verdict!=='unusable'&&Object.values(compared).every(c=>c.agree);
        fs.mkdirSync(logDir,{recursive:true});
        fs.writeFileSync(path.join(logDir,'gate-remote.json'),`${JSON.stringify({schema:1,mode:'shadow',counted:false,agree,...summary(v),compared},null,2)}\n`);
        if(v.verdict==='unusable')say(`no usable result, ${v.why}. The local gates decide, as always`);
        else for(const [id,g] of Object.entries(v.gates)){
          const c=compared[id];
          say(`${id} ${g.pass?'PASS':'FAIL'} in ${g.seconds.toFixed(0)} s${g.counts?` (${g.counts.passed} passed, ${g.counts.failed} failed, ${g.counts.skipped} skipped)`:''}; ${!c?'not run here':c.agree?'agrees with the local gate':`DISAGREES with the local gate: ${c.differ.join('; ')}`}`);
        }
        return {agree,verdict:v.verdict};
      }catch(e){say(`could not be compared: ${e.message}`);return {agree:false,verdict:'unusable'}}
    },
  };
}

/** The very commands an evidence file recorded, so that its counts can be compared one to one. */
export function evidenceJobs(evidence,gates=REMOTE_GATES) {
  return gates.flatMap(id=>{const g=evidence.gates?.find(x=>x.id===id);return (g?.commands??[]).map((c,index)=>({gate:id,index,cwd:g.cwd??'.',commands:[c.command]}))});
}

/** The whole server gates of a commit, every file in exactly one lane. */
export async function wholeJobs({repo,sha,gates=REMOTE_GATES,lanes=LIMITS.lanes}) {
  const m=gateScopeModule(repo);
  if(!m)throw new Error('this tree has no gate planner');
  const defs=JSON.parse(await gitOf(repo)('show',`${sha}:scripts/personal/node/gates-linux.scoped.json`));
  const {plans}=m.planChecks([],{reader:m.gitReader(repo,sha)});
  return gates.flatMap(id=>{
    const def=defs.find(d=>d.id===id),plan=plans.find(p=>p.id===id);
    if(!def||!plan)throw new Error(`no gate ${id}`);
    let list=m.commandsFor(plan,def);
    if(id==='server-tests'){
      const lane=/(server-test-lane\.mjs) all\b/,shard=/--shard=\d+\/2\b/;
      if(list.length!==2||!list.every(l=>l.length===1&&lane.test(l[0])&&shard.test(l[0])))throw new Error('the server-tests gate has a shape this tool does not know');
      // Every lane gets the first shard's file list. Each lane works out the split for itself, so with
      // unequal lists (the repo names a few extra files in shard 1) some files run twice and some never.
      list=[...Array.from({length:lanes},(_,i)=>[list[0][0].replace(shard,`--shard=${i+1}/${lanes}`).replace(lane,'$1 reuse')]),[list[0][0].replace(/ ?--shard=\d+\/2\b/,'').replace(lane,'$1 isolated')]];
    }
    return list.map((commands,index)=>({gate:id,index,cwd:def.cwd??'.',commands}));
  });
}

async function main() {
  const {values:v,positionals:[action='status']}=parseArgs({allowPositionals:true,options:Object.fromEntries(['commit','repo-root','gates','out','against','host','lanes'].map(x=>[x,{type:'string'}]))});
  const file=configFile();
  if(action==='enable'){
    const old=(()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return {}}})();
    const c={host:'omarchy-old',watchUnits:['matchday-*'],...old,...(v.host?{host:v.host}:{}),mode:'shadow'};
    fs.writeFileSync(file,`${JSON.stringify(c,null,2)}\n`);console.log(`shadow runs on ${c.host} are on (${file})`);return 0;
  }
  if(action==='disable'){
    try{const c=JSON.parse(fs.readFileSync(file,'utf8'));fs.writeFileSync(file,`${JSON.stringify({...c,mode:'off'},null,2)}\n`)}catch(e){if(e.code!=='ENOENT')throw e}
    console.log('shadow runs are off');return 0;
  }
  const read=readConfig(),config={host:'omarchy-old',watchUnits:['matchday-*'],...read,...(v.host?{host:v.host}:{})};
  if(action==='status'){
    console.log(`mode: ${read.mode}${read.why?` (${read.why})`:''}, file ${file}`);
    const worker=connection(config);await worker.sendCode();console.log(JSON.stringify(await worker.ask('preflight'),null,2));return 0;
  }
  if(action!=='run'||!v.commit)throw new Error('usage: ci-remote.mjs run --commit SHA | status | enable | disable');
  const repo=path.resolve(v['repo-root']??process.cwd()),lanes=Number(v.lanes)||LIMITS.lanes;
  const sha=(await gitOf(repo)('rev-parse','--verify',`${v.commit}^{commit}`)).trim();
  const out=path.resolve(v.out??fs.mkdtempSync(path.join(os.tmpdir(),'hbots-ci-remote-')));
  const against=v.against?JSON.parse(fs.readFileSync(v.against,'utf8')):null;
  let result;
  try{
    const gates=v.gates?.split(',')??REMOTE_GATES;
    const jobs=against?.sha===sha?evidenceJobs(against,gates):await wholeJobs({repo,sha,gates,lanes});
    const handle=await startRemote({repo,sha,jobs,config:{...config,limits:{...config.limits,lanes}},out,log:console.log});
    for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{void handle.stop().then(()=>process.exit(130))});
    result=await handle.wait();
  }catch(e){result={verdict:'unusable',why:e.message,gates:{},timings:{}}}
  const s=summary(result);
  if(against){
    const e=against;
    s.compared=e.sha!==sha?{error:`the evidence is for ${e.sha}`}:Object.fromEntries(Object.entries(result.gates).map(([id,g])=>{const l=e.gates.find(x=>x.id===id);return [id,l?compareGate(g,{pass:l.exit===0,counts:l.counts}):null]}));
  }
  fs.mkdirSync(out,{recursive:true});
  fs.writeFileSync(path.join(out,'summary.json'),`${JSON.stringify(s,null,2)}\n`);
  console.log(JSON.stringify(s,null,2));
  console.log(result.verdict==='unusable'?`UNUSABLE: ${result.why}. Run the gate locally.`:`${result.verdict.toUpperCase()} (${out})`);
  return EXIT[result.verdict];
}
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))
  main().then(code=>{process.exitCode=code},e=>{console.error(`FAIL: ${e.message}`);process.exitCode=2});
