// What a gate run may leave out, run again or refuse. Every case runs the real collector
// on a small repo with a stand-in `vp` that reports like the real one.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {kernelProblems} from './gate-canary.mjs';
import {NEVER_RETRIED,retryPassed,retryPlan,withFileResults} from './gate-retry.mjs';
import {gitReader} from '../hbots-release/lib/gateScope.mjs';
import {resultsAfter} from '../hbots-release/lib/resultReuse.mjs';
import {serverGateTests} from '../hbots-release/lib/serverTestSelect.mjs';
import {environmentProblems} from './pre-gate.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)),tree=path.join(here,'../../../..');
for(const key of Object.keys(process.env))if(/^(?:GATE_|HEAVY_JOB_|HBOTS_FILE_RESULTS$)/.test(key))delete process.env[key];

// Stand-in for `vp test run`: takes the same filters and flags, writes what the file
// reporter writes. `behaviour.json` maps a file to its outcomes, one per time it runs.
const VP=`#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const dir=process.env.FAKE_VP,args=process.argv.slice(4),filters=[],excluded=[];let shard=null;
for(let i=0;i<args.length;i++){if(args[i]==='--exclude')excluded.push(args[++i]);else if(args[i].startsWith('--shard='))shard=args[i].slice(8).split('/').map(Number);else if(!args[i].startsWith('-'))filters.push(args[i])}
const all=fs.readdirSync('src',{recursive:true}).map(f=>'src/'+f).filter(f=>f.endsWith('.test.ts')).sort();
let files=all.filter(f=>!excluded.includes(f)&&(!filters.length||filters.some(x=>f.includes(x))));
if(shard)files=files.filter((_,i)=>i%shard[1]===shard[0]-1);
const out=(l)=>{if(process.env.HBOTS_FILE_RESULTS)fs.appendFileSync(process.env.HBOTS_FILE_RESULTS,JSON.stringify(l)+'\\n')};
const behaviour=(()=>{try{return JSON.parse(fs.readFileSync(dir+'/behaviour.json','utf8'))}catch{return {}}})();
out({t:'start',files:files.length});let failed=0,passed=0,gone=0;
for(const file of files){
  const turn=dir+'/'+file.replaceAll('/','_');let n=0;try{n=fs.readFileSync(turn,'utf8').length}catch{}
  fs.appendFileSync(turn,'x');fs.appendFileSync(dir+'/ran',file+'\\n');
  const plan=behaviour[file]??['pass'],what=plan[Math.min(n,plan.length-1)];
  if(what==='silent'){gone++;continue}
  if(what==='kernel')fs.appendFileSync(dir+'/kernel',(Date.now()/1000)+' zram: decompression failed\\n');
  const bad=what==='fail';bad?failed++:passed++;
  out({t:'file',file,project:'',state:bad?'failed':'passed',ms:5,tests:{passed:bad?1:2,failed:bad?1:0,skipped:0},...(bad?{error:'expected 1 to be 2'}:{})});
}
out({t:'end',files:files.length-gone,unhandled:0,reason:failed?'failed':'passed'});
console.log(failed?'Tests '+failed+' failed | '+(passed*2+failed)+' passed':'Tests '+passed*2+' passed');
process.exit(failed?1:0);
`;
const ALWAYS=['persistence/Migrations.registry','testUtils/migrationTemplate','provider/AgentContextBudget','personal/agentContextBudget','personal/personalContextBudget','personal/botInstructionCoverage'];
const NAMES=['a','b','c','d','e','f'];

function fixture(run) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hbots-gate-runner-'));
  try{
    const repo=path.join(root,'repo'),releases=path.join(root,'releases'),fake=path.join(root,'fake');
    const put=(file,text)=>{fs.mkdirSync(path.dirname(path.join(repo,file)),{recursive:true});fs.writeFileSync(path.join(repo,file),text)};
    const git=(...args)=>{const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim()};
    fs.mkdirSync(repo);fs.mkdirSync(fake);
    const lib='scripts/personal/linux/hbots-release/lib';
    for(const file of fs.readdirSync(path.join(tree,lib)).filter(f=>f.endsWith('.mjs')))put(`${lib}/${file}`,fs.readFileSync(path.join(tree,lib,file)));
    put('scripts/personal/node/server-test-lane.mjs',fs.readFileSync(path.join(tree,'scripts/personal/node/server-test-lane.mjs')));
    put('scripts/personal/node/server-isolated-tests.txt','src/personal/f.test.ts # needs its own worker\n');
    put('.gitignore','node_modules\n');
    for(const name of ALWAYS)put(`apps/server/src/${name}.test.ts`,'export {};\n');
    for(const name of NAMES){put(`apps/server/src/personal/${name}.ts`,`export const ${name}=0;\n`);put(`apps/server/src/personal/${name}.test.ts`,`import {${name}} from "./${name}.ts";\nvoid ${name};\n`)}
    put('node_modules/.pnpm/lock.yaml','one\n');put('node_modules/.bin/vp',VP);fs.chmodSync(path.join(repo,'node_modules/.bin/vp'),0o755);
    git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
    const commit=(message)=>{git('add','-A');git('commit','-qm',message);return git('rev-parse','HEAD')};
    const base=commit('base');
    fs.mkdirSync(releases);fs.writeFileSync(path.join(releases,'current.txt'),`${base.slice(0,12)}\n`);
    const other=path.join(root,'other.mjs');
    fs.writeFileSync(other,`import fs from 'node:fs';
const [,,id,args]=process.argv;fs.appendFileSync(process.env.FAKE_VP+'/ran',id+'\\n');
if(id==='e2e')console.log(JSON.stringify({failed:0,journeys:(args||'j0,j1,j2,j3,j4').split(',').map(id=>({id,ok:true}))}));else if(/tests$/.test(id))console.log('Tests 3 passed (3)');`);
    const lane='NODE_ENV=test node ../../scripts/personal/node/server-test-lane.mjs all {args}';
    const guards=ALWAYS.map(n=>`src/${n}.test.ts`).join(' ');
    // `shards`: a whole run as the 1.68.20 gates file wrote it, the always-run files on shard 1 only.
    const defs=(command=lane,shards=false)=>[
      {id:'server-tests',kind:'vitest',cwd:'apps/server',commands:[`${command} ${guards}`],
        ...(shards?{concurrent:[[`${lane.replace('{args}','--shard=1/2 {args}')} ${guards}`],[lane.replace('{args}','--shard=2/2 {args}')]]}:{})},
      ...['server-tsc','web-tests','web-tsc','personal-client','hbots-mobile','hbots-mobile-kotlin','parity','release-tools'].map(id=>({id,kind:id==='web-tests'?'vitest':id.endsWith('tsc')?'tsc':'node',cwd:'.',commands:[`node '${other}' ${id}`]})),
      {id:'e2e',kind:'e2e',cwd:'.',commands:[`node '${other}' e2e {args}`]}];
    const kernel=path.join(fake,'kernel');fs.writeFileSync(kernel,'');
    const store=path.join(root,'gate-results');
    let count=0;
    const gate=({command,shards,env={},behaviour={}}={})=>{
      const sha=git('rev-parse','HEAD'),release=sha.slice(0,12),dir=path.join(releases,release);
      fs.mkdirSync(path.join(dir,'dist'),{recursive:true});fs.writeFileSync(path.join(dir,'dist/bin.mjs'),'artifact');
      fs.writeFileSync(path.join(dir,'VERSION'),`version=1.2.3\nsha=${release}\ndirty=false\n`);
      const vp=path.join(root,'fake');
      for(const f of fs.readdirSync(vp))if(f!=='kernel')fs.rmSync(path.join(vp,f));
      fs.writeFileSync(path.join(vp,'behaviour.json'),JSON.stringify(behaviour));
      const defFile=path.join(root,`gates-${++count}.json`);fs.writeFileSync(defFile,JSON.stringify(defs(command,shards)));
      const args=['--version','1.2.3','--release',release,'--repo-root',repo,'--releases-dir',releases];
      const full={...process.env,HEAVY_JOB_BASE:path.join(root,'heavy'),HEAVY_JOB_MEMORY_HIGH:'off',FAKE_VP:vp,GATE_KERNEL_LOG:kernel,GATE_SKIP_PREFLIGHT:'1',GATE_MEM_RESERVE_MB:'0',...env};
      // With it, a `node --test` started by the collector would skip its files.
      delete full.NODE_TEST_CONTEXT;
      const call=(tool,...more)=>spawnSync(process.execPath,[path.join(here,tool),...args,...more],{encoding:'utf8',timeout:60_000,env:full});
      const r=call('gate-evidence.mjs','--gates-json',defFile,'--skip-notes');
      const file=path.join(dir,'gate-evidence.json');
      let evidence=null;try{evidence=JSON.parse(fs.readFileSync(file,'utf8'))}catch{}
      return {code:r.status,out:r.stdout+r.stderr,evidence,file,dir,sha,
        ran:(()=>{try{return fs.readFileSync(path.join(vp,'ran'),'utf8').trim().split('\n')}catch{return []}})(),
        server:evidence?.gates.find(g=>g.id==='server-tests'),check:()=>call('check-gate-evidence.mjs')};
    };
    run({root,repo,put,git,commit,gate,store,base,kernel});
  }finally{fs.rmSync(root,{recursive:true,force:true})}
}
const T=(name)=>`src/personal/${name}.test.ts`;
const change=(f,names,text)=>{for(const n of names)f.put(`apps/server/src/personal/${n}.ts`,`export const ${n}=${text};\n`);return f.commit(`change ${names.join(' ')}`)};
const on={env:{GATE_REUSE:'on'}};
// `on` always runs a few of the files it could leave out, so ask what it left out or checked.
const heldFiles=(run)=>run.out.match(/^reuse \(\w+\): (\d+) of (\d+) server test files/m)?.slice(1,3).map(Number);

test('a pass is reused only while nothing it read has changed, and the seal agrees',()=>fixture(f=>{
  change(f,NAMES,1);
  const first=f.gate(on);assert.equal(first.code,0,first.out);
  assert.deepEqual(heldFiles(first),[0,6]);
  assert.equal(first.server.counts.passed,24);
  // A guard this change also selects: it must still run once.
  f.put(`apps/server/src/${ALWAYS[3]}.test.ts`,'export {}; // edited\n');
  change(f,['a'],2);
  const second=f.gate(on);assert.equal(second.code,0,second.out);
  // b to f hold; a changed, and the six guards ride along with every command. One of the five runs as a check.
  assert.deepEqual(heldFiles(second),[5,7]);
  assert.ok(second.ran.includes(T('a')));
  for(const name of ALWAYS)assert.ok(second.ran.includes(`src/${name}.test.ts`),name);
  const reused=second.server.reused.map(x=>x.file);
  assert.equal(reused.length,4);assert.ok(reused.every(file=>!second.ran.includes(file)));
  // Nothing is lost: what ran and what was reused is the plan, and the counts are the same.
  assert.deepEqual([...second.ran.filter(x=>second.server.args.includes(x)),...reused].sort(),[...second.server.args].sort());
  assert.equal(second.server.counts.passed,first.server.counts.passed);
  assert.ok(second.server.reused.every(x=>x.sha===first.sha));
  const twice=second.ran.filter((x,i)=>second.ran.indexOf(x)!==i);assert.deepEqual(twice,[],'nothing runs twice');
  assert.match(second.out,new RegExp(`reused from ${first.sha.slice(0,12)}: 4 test files`));
  let check=second.check();assert.equal(check.status,0,check.stdout+check.stderr);
  // The seal works the claims out again: a claim for a file the change reaches is refused.
  const forge=(edit)=>{const e=structuredClone(second.evidence);edit(e.gates.find(g=>g.id==='server-tests'),e);fs.writeFileSync(second.file,JSON.stringify(e));const r=second.check();fs.writeFileSync(second.file,JSON.stringify(second.evidence));return r};
  check=forge(g=>{g.reused[0].file=T('a')});assert.notEqual(check.status,0);assert.match(check.stderr,/the change can reach it/);
  check=forge(g=>{g.reused[0].run='run-made-up'});assert.notEqual(check.status,0);assert.match(check.stderr,/no record of that pass/);
  check=forge((g,e)=>{e.reuse.mode='shadow'});assert.notEqual(check.status,0);assert.match(check.stderr,/reuse was not on/);
  check=forge((g,e)=>{e.reuse.fingerprint='other'});assert.notEqual(check.status,0);assert.match(check.stderr,/another setup/);
  // A damaged record is no record.
  const record=path.join(f.store,`${second.server.reused[0].run}.json`);
  fs.writeFileSync(record,fs.readFileSync(record,'utf8').replace('"ms":5','"ms":6'));
  check=second.check();assert.notEqual(check.status,0);assert.match(check.stderr,/no record of that pass/);
}));

test('another command, toolchain or setup reuses nothing',()=>fixture(f=>{
  change(f,NAMES,1);
  assert.equal(f.gate(on).code,0);
  f.git('commit','-q','--allow-empty','-m','again');
  assert.deepEqual(heldFiles(f.gate(on)),[6,6],'the same everything holds');
  const none=(options,why)=>{const r=f.gate({env:{GATE_REUSE:'on',...options.env},command:options.command});assert.equal(r.code,0,r.out);assert.deepEqual(heldFiles(r),[0,6],why);assert.match(r.out,/ 0 of \d+ other jobs/,why)};
  const command='NODE_ENV=test EXTRA=1 node ../../scripts/personal/node/server-test-lane.mjs all {args}';
  const other=f.gate({...on,command});assert.deepEqual(heldFiles(other),[0,6],'another command');
  none({env:{LANG:'tr_TR.UTF-8'}},'another environment');
  fs.writeFileSync(path.join(f.repo,'node_modules/.pnpm/lock.yaml'),'two\n');
  none({},'other installed packages');
  f.put('apps/server/.env','A=1\n');fs.appendFileSync(path.join(f.repo,'.git/info/exclude'),'.env\n');
  none({},'another env file');
  const bin=path.join(f.root,'bin');fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'node'),`#!/bin/bash\nexec '${process.execPath}' "$@"\n`,{mode:0o755});
  none({env:{PATH:`${bin}:${process.env.PATH}`}},'another node');
}));

test('a changed manifest, gate tool or data file reuses no server test',()=>fixture(f=>{
  change(f,NAMES,1);
  assert.equal(f.gate(on).code,0);
  for(const file of ['pnpm-lock.yaml','scripts/personal/linux/dev-team-tools/gate-retry.mjs','apps/server/src/personal/words.json','apps/server/vite.config.ts','scripts/personal/node/server-test-lane.mjs']){
    const before=f.git('rev-parse','HEAD');
    const old=(()=>{try{return fs.readFileSync(path.join(f.repo,file),'utf8')}catch{return ''}})();
    f.put(file,`${old}\n`);f.commit(`change ${file}`);
    const r=f.gate({env:{GATE_REUSE:'on'}});
    assert.ok(heldFiles(r),`${file}: ${r.out}`);assert.equal(heldFiles(r)[0],0,`${file}: ${r.out}`);
    f.git('checkout','-q',before);
    fs.rmSync(f.store,{recursive:true,force:true});assert.equal(f.gate(on).code,0);
  }
}));

test('a pass falls when the change is behind a file that a module only names',()=>fixture(f=>{
  f.put('apps/server/src/deep.ts','export const deep=0;\n');f.put('apps/server/src/bin.ts','import {deep} from "./deep.ts";\nvoid deep;\n');
  f.put('apps/server/src/personal/a.ts','export const a="../bin.ts";\n');
  const before=change(f,['b','c'],1);
  f.put('apps/server/src/deep.ts','export const deep=1;\n');const after=f.commit('deep');
  const reader=gitReader(f.repo,after),{serverTest}=resultsAfter({reader,changedPaths:f.git('diff','--name-only',before,after).split('\n')});
  assert.match(serverTest(T('a')),/can reach it/);
  assert.equal(serverTest(T('b')),null);
  assert.equal(serverTest('src/persistence/Migrations.registry.test.ts'),'always runs');
  assert.match(resultsAfter({reader,changedPaths:null}).serverTest(T('b')),/unknown/);
}));

test('shadow runs everything and says what it would have left out; off keeps nothing; the default is shadow',()=>fixture(f=>{
  change(f,NAMES,1);
  const off=f.gate({env:{GATE_REUSE:'off'}});assert.equal(off.code,0,off.out);assert.equal(fs.existsSync(f.store),false);
  assert.equal(f.gate().code,0);
  change(f,['a'],2);
  const r=f.gate();assert.equal(r.code,0,r.out);
  assert.match(r.out,/^reuse \(shadow\): 5 of 6 /m);assert.equal(r.server.reused,undefined);
  assert.deepEqual(r.ran.filter(x=>/personal\/.\.test/.test(x)).sort(),[...r.server.args].sort());
  // The store's mode file turns it on; the environment wins over it.
  fs.writeFileSync(path.join(f.store,'mode'),'on\n');
  assert.match(f.gate().out,/^reuse \(on\)/m);
  assert.match(f.gate({env:{GATE_REUSE:'shadow'}}).out,/^reuse \(shadow\)/m);
  // Changes that are not committed, or a file git does not know, are not described by a commit.
  f.put('apps/server/src/personal/new.test.ts','export {};\n');
  assert.match(f.gate(on).out,/^reuse \(off\): untracked files: apps\/server\/src\/personal\/new\.test\.ts/m);
}));

test('a reused pass that turns out wrong switches reuse off until a person looks',()=>fixture(f=>{
  change(f,NAMES,1);
  assert.equal(f.gate().code,0);
  f.git('commit','-q','--allow-empty','-m','again');
  const r=f.gate({behaviour:{[T('c')]:['fail']}});
  assert.equal(r.code,1,r.out);assert.match(r.out,/reuse: WRONG, server-tests src\/personal\/c\.test\.ts failed/);
  assert.equal(r.evidence.ok,false);
  const next=f.gate(on);
  assert.match(next.out,/^reuse \(shadow\)/m);assert.match(next.out,/reuse is turned off: /);assert.equal(next.server.reused,undefined);
}));

test('one failed file runs alone once more: FLAKY with both logs when it passes, still FAIL when it does not',()=>fixture(f=>{
  change(f,NAMES,1);
  const flaky=f.gate({behaviour:{[T('b')]:['fail','pass']}});
  assert.equal(flaky.code,0,flaky.out);
  assert.equal(flaky.ran.filter(x=>x===T('b')).length,2);assert.equal(flaky.ran.filter(x=>x===T('a')).length,1);
  assert.match(flaky.out,/^  server-tests .* FLAKY /m);assert.match(flaky.out,/FLAKY: src\/personal\/b\.test\.ts failed, then passed alone/);
  const [entry]=flaky.server.flaky;
  assert.equal(entry.file,T('b'));assert.equal(entry.error,'expected 1 to be 2');
  for(const log of [entry.firstLog,entry.retryLog])assert.ok(fs.statSync(log).size>0,log);
  assert.match(fs.readFileSync(entry.firstLog,'utf8'),/1 failed/);
  assert.equal(flaky.server.counts.flaky,1);assert.equal(flaky.server.counts.failed,0);
  assert.equal(flaky.check().status,0);
  const line=JSON.parse(fs.readFileSync(path.join(f.store,'flakes.jsonl'),'utf8').trim());
  assert.equal(line.file,T('b'));
  // Its pass is not kept for later.
  const record=JSON.parse(fs.readFileSync(path.join(f.store,fs.readdirSync(f.store).find(x=>x.startsWith('run-'))),'utf8'));
  assert.equal(record.body.server.files[T('b')],undefined);assert.ok(record.body.server.files[T('a')]);
  // Evidence that drops the word is refused.
  const e=structuredClone(flaky.evidence);delete e.gates.find(g=>g.id==='server-tests').flaky;
  fs.writeFileSync(flaky.file,JSON.stringify(e));const check=flaky.check();
  assert.notEqual(check.status,0);assert.match(check.stderr,/a failed command reads as passed with no retry named/);

  const real=f.gate({behaviour:{[T('b')]:['fail']}});
  assert.equal(real.code,1,real.out);assert.equal(real.evidence.ok,false);assert.match(real.out,/fail again, so the failure stands/);
  assert.equal(real.ran.filter(x=>x===T('b')).length,2,'one retry, not more');
  assert.ok(fs.existsSync(path.join(real.dir,'gate-evidence-logs/earlier-1')),'the first run keeps its logs');
}));

test('a guard, a test this release changed, or more than three files get no second try',()=>fixture(f=>{
  f.put('apps/server/src/personal/a.test.ts','import {a} from "./a.ts";\nvoid a; // edited\n');
  change(f,NAMES,1);
  const guard='src/personal/botInstructionCoverage.test.ts';
  for(const [files,why] of [[[guard],/is never retried/],[[T('a')],/a\.test\.ts changed in this release/],[['b','c','d','e'].map(T),/4 files failed/]]){
    const r=f.gate({behaviour:Object.fromEntries(files.map(x=>[x,['fail','pass']]))});
    assert.equal(r.code,1,r.out);assert.match(r.out,why);
    for(const file of files)assert.equal(r.ran.filter(x=>x===file).length,1,file);
  }
}));

test('a planned test file that never reports fails the gate',()=>fixture(f=>{
  change(f,NAMES,1);
  const r=f.gate({behaviour:{[T('d')]:['silent']}});
  assert.equal(r.code,1,r.out);assert.match(r.out,/1 planned files never ran: src\/personal\/d\.test\.ts/);
  assert.deepEqual(r.server.unreported,[T('d')]);
}));

test('a whole server run fails when a planned file never ran, and an always-run file counts as planned',()=>fixture(f=>{
  const GUARDS=ALWAYS.map(n=>`src/${n}.test.ts`),PLANNED=[...NAMES.map(T),...GUARDS].sort();
  f.put('apps/server/vite.config.ts','export default {};\n');f.commit('server test config');
  const whole=(options)=>f.gate({shards:true,...options});
  const good=whole();
  assert.equal(good.code,0,good.out);assert.equal(good.server.mode,'whole');assert.ok(good.server.commands.length>2);
  assert.deepEqual(good.ran.filter(x=>x.startsWith('src/')).sort(),PLANNED);
  assert.deepEqual([good.server.counts.plannedFiles,good.server.counts.files,good.server.unreported],[PLANNED.length,PLANNED.length,undefined]);
  // One inside the gate folders, one that only the command names; with and without kept results.
  for(const [file,env] of [[T('d'),{}],['src/testUtils/migrationTemplate.test.ts',{}],[T('d'),{GATE_REUSE:'off'}]]){
    const r=whole({behaviour:{[file]:['silent']},env});
    assert.equal(r.code,1,r.out);assert.ok(r.out.includes(`1 planned files never ran: ${file}`),r.out);
    assert.deepEqual(r.server.unreported,[file]);assert.equal(r.evidence.ok,false);
  }
}));

test('a gate that ran during a kernel memory error runs again, and fails if it happens again',()=>fixture(f=>{
  change(f,NAMES,1);
  // Lines from before the job say nothing about it.
  fs.writeFileSync(f.kernel,`${Date.now()/1000-3600} zram: decompression failed\n`);
  assert.equal(f.gate().evidence.gates.some(g=>g.suspect),false);
  const once=f.gate({behaviour:{[T('a')]:['kernel','pass']}});
  assert.equal(once.code,0,once.out);assert.match(once.out,/server-tests job 1: SUSPECT/);
  assert.ok(once.server.suspect[0].log);assert.equal(once.ran.filter(x=>x===T('b')).length,2);
  const twice=f.gate({behaviour:{[T('a')]:['kernel']}});
  assert.equal(twice.code,1,twice.out);assert.equal(twice.server.suspect.at(-1).final,true);
}));

test('the pre-gate reports every failure at once and no gate starts',()=>fixture(f=>{
  change(f,NAMES,1);
  const tests='scripts/personal/linux/hbots-release/tests';
  f.put('scripts/personal/parity/parity.json','{}\n');
  f.put('scripts/personal/parity/parity-matrix.mjs',"console.error('parity.json is out of date: 1 commit');process.exit(1)\n");
  f.put(`${tests}/golden-selection.test.mjs`,"import test from 'node:test';\ntest('golden',()=>{throw new Error('snapshot differs')});\n");
  f.put(`${tests}/gate-defs.test.mjs`,"import test from 'node:test';\ntest('defs',()=>{});\n");
  f.commit('three broken ledgers');
  const r=f.gate({env:{GATE_SKIP_PREFLIGHT:''},behaviour:{'src/personal/personalContextBudget.test.ts':['fail']}});
  assert.notEqual(r.code,0);
  assert.match(r.out,/^pre-gate: FAIL/m);
  for(const line of [/FAIL parity .*parity\.json is out of date: 1 commit/,/FAIL golden-selection /,/PASS gate-defs /,/FAIL server guards /])assert.match(r.out,line);
  assert.equal(r.ran.some(x=>['server-tsc','web-tests','e2e'].includes(x)),false,r.ran.join());
}));

test('the planner knows every test file a whole server run starts, also beside a gate folder',()=>{
  // vitest reads src/mcp as the start of a path. A file missing here would drop out of a run with reuse on.
  const files=['src/mcp/a.test.ts','src/mcpApps/b.test.ts','src/processRunner.test.ts','src/personal/c.test.tsx','src/personal/c.ts','src/http/d.test.ts'];
  const reader={exists:()=>true,read:()=>'',listFiles:()=>files.map(f=>`apps/server/${f}`)};
  assert.deepEqual(serverGateTests(reader),['src/mcp/a.test.ts','src/mcpApps/b.test.ts','src/personal/c.test.tsx','src/processRunner.test.ts']);
});

test('the machine check names a temp folder the tests cannot use',()=>{
  assert.match(environmentProblems({tempBase:'/dev/shm'}).join(),/system folder/);
  assert.match(environmentProblems({tempBase:'/no/such/folder'}).join(),/does not exist/);
  assert.match(environmentProblems({needMb:1_000_000_000}).join(),/no room/);
});

test('the kernel check knows the messages of a bad memory or disk and nothing else',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hbots-kernel-')),file=path.join(dir,'log'),now=Date.now();
  const lines=(...messages)=>{fs.writeFileSync(file,messages.map(m=>`${now/1000} host kernel: ${m}`).join('\n'));return kernelProblems(now,{file}).lines.length};
  try{
    assert.equal(lines('zram: Decompression failed! err=-22','BTRFS error (device dm-0): bdev /dev/mapper/root errs','BTRFS warning (device dm-0): csum failed root 5','node[123]: segfault at 0 ip 0','mce: [Hardware Error]: Machine check events logged'),5);
    assert.equal(lines('usb 1-1: new device','BTRFS info (device dm-0): balance: start','wlan0: associated','brave[12]: segfault at 0','perf: interrupt took too long'),0);
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
});

test('the retry plan keeps the command, and a retry with fewer tests does not count',()=>{
  const lane='NODE_ENV=test node ../../scripts/personal/node/server-test-lane.mjs reuse --shard=1/7';
  const file={file:'src/x.test.ts',project:'',state:'failed',tests:{passed:3,failed:1,skipped:0}},results={complete:true,files:[file]};
  const plan=(command,over={})=>retryPlan({result:[{command,exit:1}],results,...over});
  assert.equal(plan(lane).command,'NODE_ENV=test vp test run src/x.test.ts');
  assert.equal(plan('NODE_ENV=test vp test run --project unit src/features').command,'NODE_ENV=test vp test run --project unit src/x.test.ts');
  assert.match(plan('NODE_ENV=test vp test run --bail=1').why,/unknown flag/);
  assert.match(plan('node other.mjs').why,/not a vitest run/);
  assert.match(plan(lane,{results:{complete:false,files:[file]}}).why,/did not finish/);
  assert.equal(withFileResults('node other.mjs'),null);
  for(const name of ['src/persistence/Migrations/080.test.ts','src/personal/agentContextBudget.test.ts','src/auth/Token.test.ts'])assert.match(name,NEVER_RETRIED);
  const again=(tests,state='passed')=>retryPassed({files:[file],result:[{exit:0}],results:{complete:true,files:[{...file,state,tests}]}});
  assert.equal(again({passed:4,failed:0,skipped:0}),true);
  assert.equal(again({passed:3,failed:0,skipped:1}),false);
  assert.equal(again({passed:3,failed:0,skipped:0}),false);
  assert.equal(again({passed:3,failed:1,skipped:0},'failed'),false);
});

test('the worker runs in shadow: whatever it says, the local gates alone make the evidence',()=>fixture(f=>{
  f.put('package.json','{"packageManager":"pnpm@12.18.0"}\n');f.put('pnpm-lock.yaml','packages:\n');
  change(f,NAMES,1);
  const worker=path.join(f.root,'worker'),config=path.join(f.root,'ci-remote.json');fs.mkdirSync(path.join(worker,'browsers'),{recursive:true});
  fs.writeFileSync(path.join(worker,'tree'),f.git('rev-parse','HEAD^{tree}'));
  const shadow=(how)=>{fs.writeFileSync(config,JSON.stringify({mode:'shadow',connect:[process.execPath,path.join(here,'tests/fake-ci-worker.mjs'),worker,how],browsersDir:path.join(worker,'browsers'),pollMs:50}));return {GATE_REMOTE_CONFIG:config}};
  const kept=(run)=>JSON.parse(fs.readFileSync(path.join(run.dir,'gate-evidence-logs/gate-remote.json'),'utf8'));
  // The worker says all passed. Here a test fails, so the gate fails.
  const lying=f.gate({env:shadow('ok'),behaviour:{[T('a')]:['fail']}});
  assert.notEqual(lying.code,0,lying.out);assert.equal(lying.evidence.ok,false);assert.notEqual(lying.server.exit,0);
  assert.match(lying.out,/worker \(shadow\): server-tests PASS .*DISAGREES with the local gate: here FAIL, on the worker PASS/);
  assert.equal(kept(lying).verdict,'pass');assert.equal(kept(lying).agree,false);
  // The worker is gone, or says a test failed. Here all pass, so the gate passes.
  for(const [how,said] of [['offline',/no usable result, the worker cannot be reached.*The local gates decide/],['failing',/server-tests FAIL .*DISAGREES/]]){
    const run=f.gate({env:shadow(how)});
    assert.equal(run.code,0,run.out);assert.match(run.out,said);assert.equal(run.evidence.ok,true);
    assert.ok(!/remote|worker/.test(JSON.stringify(run.evidence.gates)));assert.equal(run.check().status,0);
  }
  // Without a config file nobody is asked.
  const off=f.gate({env:{GATE_REMOTE_CONFIG:path.join(f.root,'none.json')}});
  assert.equal(off.code,0,off.out);assert.ok(!/worker \(shadow\)/.test(off.out));
}));
