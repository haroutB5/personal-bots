// The CI worker's rules: what the sandbox shows, what the proxy lets through, and that a
// result which is late, missing, altered or about something else never counts as a pass.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {JOB_ID,LOG_NAME,depsKeyOf,folderHash,installInputs,pnpmPins,readPlain,sha256,sign} from './ci-common.mjs';
import {IN,proxyDecision,publicAddress,sandboxArgs,startProxy,writeEtc} from './ci-sandbox.mjs';
import {compareGate,countsOf,evidenceJobs,judge,preflightProblem,readConfig,shadow,startRemote,wholeJobs} from './ci-remote.mjs';

const here=path.dirname(fileURLToPath(import.meta.url)),tree=path.resolve(here,'../../../..');
for(const key of Object.keys(process.env))if(/^GATE_/.test(key))delete process.env[key];
const temp=(t)=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hbots-ci-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir};
const KEY='ab'.repeat(32);

// ---- A result that is right, to break in one place at a time ------------------------------
const LANE='NODE_ENV=test node ../../scripts/personal/node/server-test-lane.mjs reuse src/a';
function good(dir,{fail=false,edit=()=>{}}={}) {
  const spec={id:'job-20261226000000-0123456789ab-0a0b0c0d',nonce:'n1',commit:'c'.repeat(40),tree:'d'.repeat(40),
    toolchain:{recipe:1,node:'v24.22.3',nodeSha:'e',pnpm:'12.18.0',browsers:'f',depsKey:'g'},
    jobs:[{gate:'server-tests',index:0,cwd:'apps/server',commands:[LANE]},{gate:'server-tsc',index:0,cwd:'apps/server',commands:['tsc']}]};
  const text={
    'server-tests.1.log':`      Tests  ${fail?'1 failed | 2 passed':'3 passed'} | 1 skipped (4)\n`,
    'server-tests.1.files.jsonl':[{t:'start'},{t:'file',file:'src/a.test.ts',state:fail?'failed':'passed',tests:{passed:fail?2:3,failed:fail?1:0,skipped:1}},{t:'end',files:1,unhandled:0,reason:'passed'}].map(l=>JSON.stringify(l)+'\n').join(''),
    'server-tsc.1.log':'ok\n','server-tsc.1.files.jsonl':'',
  };
  const files=new Map(Object.entries(text).map(([name,body])=>[name,Buffer.from(body)]));
  const job=(name,gate,command,exit)=>({name,gate,index:0,commands:[{command,exit}],startOffset:0,seconds:5,dirty:[],log:`${name}.log`,logSha:sha256(files.get(`${name}.log`)),files:`${name}.files.jsonl`,filesSha:sha256(files.get(`${name}.files.jsonl`))});
  const result={schema:1,id:spec.id,nonce:spec.nonce,commit:spec.commit,tree:spec.tree,toolchain:{...spec.toolchain,bwrap:'x'},abort:null,kernel:{available:true,lines:[]},install:{cold:false},
    escape:{test:[{what:'read x',held:true}]},jobs:[job('server-tests.1','server-tests',LANE,fail?1:0),job('server-tsc.1','server-tsc','tsc',0)]};
  edit({spec,result,files});
  for(const [name,body] of files)fs.writeFileSync(path.join(dir,name),body);
  const bytes=Buffer.from(JSON.stringify(result));
  return {spec,key:KEY,bytes,signature:sign(KEY,bytes),files,out:dir};
}

test('a whole, signed result is a pass, and a failing test in it is a failure',(t)=>{
  const pass=judge(good(temp(t)));
  assert.equal(pass.verdict,'pass',pass.why);
  assert.deepEqual(pass.gates['server-tests'].counts,{passed:3,failed:0,skipped:1});
  const fail=judge(good(temp(t),{fail:true}));
  assert.equal(fail.verdict,'fail',fail.why);
  assert.deepEqual(fail.gates['server-tests'].failed,[{file:'src/a.test.ts',error:null}]);
  assert.equal(fail.gates['server-tsc'].pass,true);
});

test('anything wrong with a result makes it unusable, never a pass',(t)=>{
  const cases={
    'another tree':[({result})=>{result.tree='0'.repeat(40)},/ran tree/],
    'another commit':[({result})=>{result.commit='0'.repeat(40)},/ran tree/],
    'another job':[({result})=>{result.nonce='n0'},/another job/],
    'given up':[({result})=>{result.abort='low memory'},/gave up: low memory/],
    'another node':[({result})=>{result.toolchain.nodeSha='x'},/another nodeSha/],
    'other packages':[({result})=>{result.toolchain.depsKey='x'},/another depsKey/],
    'kernel error':[({result})=>{result.kernel.lines=['zram: decompression failed']},/kernel reported/],
    'kernel log unread':[({result})=>{result.kernel.available=false},/could not be read/],
    'a wall that did not hold':[({result})=>{result.escape.test[0].held=false},/sandbox was not proven/],
    'walls not tried':[({result})=>{result.escape={}},/sandbox was not proven/],
    'cold install without its checks':[({result})=>{result.install.cold=true},/sandbox was not proven/],
    'a job missing':[({result})=>{result.jobs.pop()},/1 of 2 jobs/],
    'a job twice':[({result})=>{result.jobs[1]=result.jobs[0]},/2 of 2 jobs/],
    'another command':[({result})=>{result.jobs[1].commands[0].command='true'},/not a job that was asked for/],
    'a log changed after signing':[({files})=>{files.set('server-tests.1.log',Buffer.from('      Tests  9 passed (9)\n'))},/not the one the worker signed/],
    'a file list changed after signing':[({files})=>{files.set('server-tests.1.files.jsonl',Buffer.from('{"t":"start"}\n'))},/not the one the worker signed/],
    'a log missing':[({files})=>{files.delete('server-tsc.1.log')},/not the one the worker signed/],
    'tracked files changed':[({result})=>{result.jobs[0].dirty=[' M a.ts']},/changed tracked files/],
    'a run that died half way':[({result,files})=>{const cut=Buffer.from('{"t":"start"}\n');files.set('server-tests.1.files.jsonl',cut);result.jobs[0].filesSha=sha256(cut)},/did not say which test files/],
    'exit 0 with a failed file':[({result})=>{result.jobs[0].commands[0].exit=0},/disagree/,{fail:true}],
    'exit 1 with nothing failed':[({result})=>{result.jobs[0].commands[0].exit=1},/disagree/],
  };
  for(const [name,[edit,why,options]] of Object.entries(cases)){
    const v=judge(good(temp(t),{...options,edit}));
    assert.equal(v.verdict,'unusable',name);assert.match(v.why,why,name);assert.deepEqual(v.gates,{},name);
  }
  const g=good(temp(t));
  assert.match(judge({...g,signature:sign('cd'.repeat(32),g.bytes)}).why,/not signed/);
  assert.match(judge({...g,signature:''}).why,/not signed/);
  assert.match(judge({...g,bytes:Buffer.from(g.bytes.toString().replace('"abort":null','"abort":""'))}).why,/not signed/);
});

test('counts add up over the lanes of a log',()=>{
  assert.deepEqual(countsOf('\x1b[2m      Tests \x1b[22m 1 failed | 20 passed | 3 skipped (24)\n Tests  4 passed (4)\nTestsuite 9 passed'),{passed:24,failed:1,skipped:3});
});

test('the comparison names every difference',()=>{
  const f=(file,passed=1,failed=0)=>({file,state:failed?'failed':'passed',tests:{passed,failed,skipped:0}}),g=(files,pass=true)=>({pass,counts:{passed:files.length,failed:0,skipped:0},files});
  assert.deepEqual(compareGate(g([f('a'),f('b')]),g([f('b'),f('a')])),{agree:true,differ:[]});
  assert.match(compareGate(g([f('a')],false),g([f('a')])).differ[0],/here PASS, on the worker FAIL/);
  assert.match(compareGate(g([f('a'),f('b')]),g([f('a'),f('c')])).differ.join(),/2 test files: b, c/);
  assert.match(compareGate(g([f('a')]),g([f('a'),f('b')])).differ.join(),/passed: here 2, on the worker 1/);
});

test('the preflight refuses a worker that is busy, different or short of room',()=>{
  const spec={toolchain:{recipe:1,nodeSha:'e',node:'v24'},limits:{reserveMb:1000,minMemoryMb:4000}};
  const ok={recipe:1,busy:null,nodeSha:'e',bwrap:'bubblewrap 0.13.1',kernel:{available:true,lines:[]},availMb:6000,diskFreeGb:100};
  assert.equal(preflightProblem(ok,spec),null);
  for(const [change,why] of [[{busy:'job-x'},/busy/],[{nodeSha:'x'},/node/],[{bwrap:''},/bubblewrap/],[{availMb:4500},/4500 MB free/],[{diskFreeGb:3},/disk/],[{recipe:0},/other code/],[{kernel:{available:false,lines:[]}},/kernel log/],[{kernel:{available:true,lines:['Bad page']}},/Bad page/]])
    assert.match(preflightProblem({...ok,...change},spec),why);
});

test('no file, a broken file or an unknown mode all mean off',(t)=>{
  const file=path.join(temp(t),'c.json');
  assert.equal(readConfig(file).mode,'off');
  for(const [text,mode] of [['{',"off"],['{"mode":"off","host":"w"}','off'],['{"mode":"on","host":"w"}','off'],['{"mode":"shadow"}','off'],['{"mode":"shadow","host":"-oProxyCommand=x"}','off'],['{"mode":"shadow","host":"w"}','shadow']]){
    fs.writeFileSync(file,text);assert.equal(readConfig(file).mode,mode,text);
  }
});

// ---- The sandbox ----------------------------------------------------------------------------
test('the sandbox is built from nothing: no home, no run folder, no network, only our environment',()=>{
  const p={binDir:'/w/bin',nodeDir:'/w/node',etcDir:'/w/etc',etcFiles:['passwd'],browsersDir:'/w/b',depsDir:'/w/deps',srcDir:'/w/repo',command:['true']};
  const args=sandboxArgs({...p,kind:'test'}),all=args.join(' ');
  for(const need of ['--unshare-all','--disable-userns','--clearenv','--die-with-parent','--new-session'])assert.ok(args.includes(need),need);
  assert.ok(!args.includes('--share-net'));
  assert.ok(!args.includes('--bind')&&!args.includes('--dev-bind'),'a test run can write to nothing on disk');
  assert.match(all,/--overlay-src \/w\/deps --overlay-src \/w\/repo --tmp-overlay \/work\/hbots/);
  const sources=args.flatMap((a,i)=>/^--ro-bind/.test(a)?[args[i+1]]:[]);
  for(const s of sources)assert.ok(s==='/usr'||s==='/opt/brave-bin'||s.startsWith('/w/')||s.startsWith('/etc/'),s);
  assert.ok(!sources.some(s=>/^\/(?:home|run|var|root|etc)?$/.test(s)));
  const install=sandboxArgs({...p,kind:'install',proxyDir:'/w/p',storeDir:'/w/store'});
  assert.deepEqual(install.flatMap((a,i)=>a==='--bind'?[install[i+1]]:[]),['/w/deps','/w/store']);
  assert.ok(!install.includes('--share-net'));
  assert.throws(()=>sandboxArgs({...p,kind:'other'}),/unknown sandbox/);
});

const hasBwrap=spawnSync('bwrap',['--unshare-all','--ro-bind','/','/','true']).status===0;
test('from inside a real sandbox the home folder, the network and other processes are gone',{skip:hasBwrap?false:'no working bwrap here'},async(t)=>{
  const dir=temp(t),mk=(name)=>{const d=path.join(dir,name);fs.mkdirSync(d,{recursive:true});return d};
  const src=mk('src'),secret=path.join(os.homedir(),'.ssh');mk('src/.git');fs.writeFileSync(path.join(src,'a'),'commit');
  const etcDir=path.join(dir,'etc'),server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const base={kind:'test',binDir:here,nodeDir:path.dirname(path.dirname(process.execPath)),etcDir,etcFiles:writeEtc(etcDir),depsDir:mk('deps'),srcDir:src,tmpMb:64,homeMb:64};
  const go=(command,extra={})=>spawnSync('bwrap',sandboxArgs({...base,...extra,command}),{env:{},encoding:'utf8'});
  const checks=JSON.stringify({read:[secret,os.homedir(),dir,'/etc/shadow',`/run/user/${process.getuid()}`],connect:[`127.0.0.1:${server.address().port}`,'1.1.1.1:443'],write:['/','/usr','/etc',IN.bin,IN.git]});
  const r=go([`${IN.node}/bin/node`,`${IN.bin}/ci-sandbox.mjs`,'inside-checks',checks]);
  assert.equal(r.status,0,r.stderr);
  const rows=JSON.parse(r.stdout);
  assert.ok(rows.length>=16);
  assert.deepEqual(rows.filter(x=>!x.held),[]);
  // Writes work, and are gone afterwards.
  const w=go(['/usr/bin/bash','-c','echo changed > a; echo new > b; cat a'],{cwd:IN.repo});
  assert.equal(w.stdout.trim(),'changed',w.stderr);
  assert.equal(fs.readFileSync(path.join(src,'a'),'utf8'),'commit');assert.ok(!fs.existsSync(path.join(src,'b')));
});

test('the proxy lets the npm registry through and nothing on a private address',async(t)=>{
  for(const a of ['10.0.0.5','192.168.0.97','172.17.0.1','100.81.208.63','127.0.0.1','169.254.1.1','0.0.0.0','224.0.0.1','::1','fd7a:115c:a1e0::1','fe80::1','::ffff:192.168.0.1','2002:c0a8:1::','2001::1','nonsense'])assert.equal(publicAddress(a),false,a);
  for(const a of ['104.16.1.34','172.32.0.1','100.128.0.1','2606:4700::6810:122'])assert.equal(publicAddress(a),true,a);
  assert.equal(proxyDecision('registry.npmjs.org:443').ok,true);
  for(const x of ['registry.npmjs.org:80','registry.npmjs.org.evil.com:443','github.com:443','192.168.0.97:22','user@registry.npmjs.org:443','',undefined])assert.equal(proxyDecision(x).ok,false,String(x));

  const dir=temp(t),sock=path.join(dir,'s');let answer=[{address:'104.16.1.34'}];const dialled=[];
  const upstream=net.createServer(s=>s.end('hello')).listen(0,'127.0.0.1');t.after(()=>upstream.close());
  const proxy=await startProxy(sock,{lookup:async()=>answer,connect:(o)=>{dialled.push(o.host);return net.connect(upstream.address().port,'127.0.0.1')}});
  t.after(()=>proxy.close());
  const ask=(target)=>new Promise((resolve,reject)=>{const q=http.request({socketPath:sock,method:'CONNECT',path:target});q.once('connect',(res,s)=>{s.destroy();resolve(res.statusCode)});q.once('error',reject);q.end()});
  assert.equal(await ask('registry.npmjs.org:443'),200);
  assert.equal(await ask('github.com:443'),403);
  // A registry name that answers with an address in the house goes nowhere.
  answer=[{address:'192.168.0.97'}];
  assert.equal(await ask('registry.npmjs.org:443'),403);
  assert.deepEqual(dialled,['104.16.1.34']);
  assert.equal(proxy.seen.allowed['registry.npmjs.org:443'],1);
  assert.equal(Object.keys(proxy.seen.refused).length,2);
});

// ---- What both sides share --------------------------------------------------------------------
test('the packages key follows what an install reads, and nothing else',()=>{
  const line=(file,id='1')=>`100644 blob ${id}\t${file}`,key=(...lines)=>depsKeyOf({inputs:installInputs(lines.join('\0')+'\0','x@file:apps/mobile/modules/m(react@1):\n'),nodeSha:'n',pnpm:'12'});
  const base=key(line('package.json'),line('pnpm-lock.yaml'),line('apps/server/src/a.ts'));
  assert.equal(key(line('package.json'),line('pnpm-lock.yaml'),line('apps/server/src/a.ts','2')),base);
  for(const changed of [line('patches/a.patch'),line('apps/web/package.json'),line('pnpm-workspace.yaml'),line('.npmrc'),line('apps/mobile/deps/x.tgz'),line('apps/mobile/modules/m/a.kt')])assert.notEqual(key(line('package.json'),line('pnpm-lock.yaml'),changed),base,changed);
  assert.equal(key(line('package.json'),line('pnpm-lock.yaml'),line('apps/mobile/modules/m2/a.kt')),base);
  assert.notEqual(key(line('package.json','2'),line('pnpm-lock.yaml')),base);
});

test('pnpm is pinned by the repo lockfile',()=>{
  const version=/^pnpm@(.+)$/.exec(JSON.parse(fs.readFileSync(path.join(tree,'package.json'),'utf8')).packageManager)[1];
  const pins=pnpmPins(fs.readFileSync(path.join(tree,'pnpm-lock.yaml'),'utf8'),version);
  assert.match(pins.get(`pnpm@${version}`),/^sha512-/);assert.match(pins.get(`@pnpm/exe.linux-x64@${version}`),/^sha512-/);
  assert.throws(()=>pnpmPins('packages:\n',version),/no integrity/);
});

test('links and odd names are not followed',(t)=>{
  const dir=temp(t);fs.writeFileSync(path.join(dir,'real'),'x');fs.symlinkSync('real',path.join(dir,'link'));
  assert.equal(readPlain(path.join(dir,'real'),10).toString(),'x');
  assert.throws(()=>readPlain(path.join(dir,'link'),10));assert.throws(()=>readPlain(path.join(dir,'real'),0),/plain file/);
  for(const name of ['../result.json','a/b.log','.log','x.sh'])assert.ok(!LOG_NAME.test(name),name);
  for(const id of ['..','job-1','job-20261226000000-0123456789ab-0a0b0c0d/..'])assert.ok(!JOB_ID.test(id),id);
  const before=folderHash(dir);fs.writeFileSync(path.join(dir,'real'),'y');assert.notEqual(folderHash(dir),before);
});

test('the whole server gate is cut into lanes that cover it once',async()=>{
  const jobs=await wholeJobs({repo:tree,sha:'HEAD',lanes:7}),server=jobs.filter(j=>j.gate==='server-tests').map(j=>j.commands[0]);
  assert.equal(server.length,8);
  assert.deepEqual(server.slice(0,7).map(c=>/ reuse --shard=(\d\/7) /.exec(c)?.[1]),['1/7','2/7','3/7','4/7','5/7','6/7','7/7']);
  assert.match(server[7],/ isolated (?!.*--shard)/);
  // Every lane works out the split from its own list: unequal lists would leave files out.
  assert.equal(new Set(server.slice(0,7).map(c=>c.replace(/--shard=\d\/7/,''))).size,1);
  assert.match(server[0],/Migrations\.registry/);
  assert.equal(jobs.filter(j=>j.gate==='server-tsc').length,1);
});

test('a comparison runs the very commands the evidence recorded',()=>{
  const evidence={gates:[{id:'server-tests',cwd:'apps/server',commands:[{command:'a --shard=1/2',exit:0},{command:'a --shard=2/2',exit:0}]},{id:'other',commands:[{command:'x'}]}]};
  assert.deepEqual(evidenceJobs(evidence),[{gate:'server-tests',index:0,cwd:'apps/server',commands:['a --shard=1/2']},{gate:'server-tests',index:1,cwd:'apps/server',commands:['a --shard=2/2']}]);
});

// ---- The laptop's side of a run, against a stand-in worker --------------------------------------
// tests/fake-ci-worker.mjs takes the remote command as its last argument, like ssh does.
const FAKE=path.join(here,'tests/fake-ci-worker.mjs');
function fakeWorker(t,how) {
  const dir=temp(t),repo=path.join(dir,'repo'),browsersDir=path.join(dir,'browsers');
  fs.mkdirSync(repo);fs.mkdirSync(browsersDir);fs.writeFileSync(path.join(browsersDir,'b'),'b');
  fs.writeFileSync(path.join(repo,'package.json'),'{"packageManager":"pnpm@12.18.0"}');fs.writeFileSync(path.join(repo,'pnpm-lock.yaml'),'packages:\n');
  const git=(...a)=>{const r=spawnSync('git',['-C',repo,'-c','user.name=F','-c','user.email=f@example.invalid',...a],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim()};
  git('init','-q');git('add','-A');git('commit','-qm','one');
  fs.writeFileSync(path.join(dir,'tree'),git('rev-parse','HEAD^{tree}'));
  const config={mode:'shadow',connect:[process.execPath,FAKE,dir,how],pollMs:20,silenceMs:150,...(how==='slow'?{deadlineSeconds:0.4}:{})};
  const jobs=[{gate:'server-tests',index:0,cwd:'apps/server',commands:[LANE]},{gate:'server-tsc',index:0,cwd:'apps/server',commands:['tsc']}];
  return {dir,repo,sha:git('rev-parse','HEAD'),config,jobs,browsersDir,out:path.join(dir,'out')};
}
const verdictOf=async(f)=>{try{return await (await startRemote(f)).wait()}catch(e){return {verdict:'unusable',why:e.message}}};

test('a healthy worker answers with what it ran',async(t)=>{
  const pass=await verdictOf(fakeWorker(t,'ok'));
  assert.equal(pass.verdict,'pass',pass.why);assert.equal(pass.gates['server-tests'].counts.passed,2);
  const fail=await verdictOf(fakeWorker(t,'failing'));
  assert.equal(fail.verdict,'fail',fail.why);assert.equal(fail.gates['server-tests'].failed[0].file,'src/a.test.ts');
});

for(const [how,why,stops] of [['offline',/cannot be reached.*No route to host/],['busy',/busy with job-x/],['killed',/ended without a result/,true],['silent',/no sign of life/,true],['slow',/not finished after/,true],['tree',/ran tree 0000/],['result',/not signed/],['log',/not the one the worker signed/]])
  test(`a worker that is ${how} proves nothing: run it here`,async(t)=>{
    const f=fakeWorker(t,how),v=await verdictOf(f);
    assert.equal(v.verdict,'unusable');assert.match(v.why,why);
    // A job that may still be running is told to stop.
    assert.equal(fs.existsSync(path.join(f.dir,'stopped')),Boolean(stops));
  });

test('the shadow run compares and writes, and cannot fail or change a gate',async(t)=>{
  const files=[{file:'src/a.test.ts',state:'passed',tests:{passed:2,failed:0,skipped:0}}];
  const local=()=>({'server-tests':{pass:true,counts:{passed:2,failed:0,skipped:0},files},'server-tsc':{pass:true}});
  for(const [how,agree,line] of [['ok',true,/server-tests PASS .*agrees/],['failing',false,/DISAGREES.*here PASS, on the worker FAIL/],['offline',false,/no usable result.*local gates decide/]]){
    const f=fakeWorker(t,how),said=[],gates=local();
    const r=await shadow({repo:f.repo,sha:f.sha,jobs:f.jobs,logDir:f.out,config:{...f.config,browsersDir:f.browsersDir},log:(l)=>said.push(l)}).finish(gates);
    assert.equal(r.agree,agree,how);assert.match(said.join('\n'),line);assert.deepEqual(gates,local());
    const kept=JSON.parse(fs.readFileSync(path.join(f.out,'gate-remote.json'),'utf8'));
    assert.equal(kept.counted,false);assert.equal(kept.agree,agree);
  }
  const f=fakeWorker(t,'slow'),r=await shadow({repo:f.repo,sha:f.sha,jobs:f.jobs,logDir:f.out,config:{...f.config,deadlineSeconds:60,browsersDir:f.browsersDir},log:()=>{}}).finish(local(),{waitMs:300});
  assert.equal(r.verdict,'unusable');
  assert.equal(shadow({repo:f.repo,sha:f.sha,jobs:f.jobs,logDir:f.out,config:{mode:'off'}}),null);
});
