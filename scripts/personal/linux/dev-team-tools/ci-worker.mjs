// The worker half of the CI worker (ci-remote.mjs is the laptop half). It runs on the worker
// machine as the normal user, outside the sandbox, and is only ever started by the laptop
// over ssh. It never connects to the laptop. Code under test runs in ci-sandbox.mjs only.
//   node ci-worker.mjs <preflight|receive|browsers|start|run|status|stop|cat> ...
// Everything it keeps is in one folder, ~/hbots-ci (HBOTS_CI_ROOT moves it, for tests).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {JOB_ID,LOG_NAME,REMOTE_GATES,RECIPE,depsKeyOf,folderHash,installInputs,pnpmPins,readPlain,run,sha256File,sign} from './ci-common.mjs';
import {IN,sandboxArgs,startProxy,writeEtc} from './ci-sandbox.mjs';
import {kernelProblems} from './gate-canary.mjs';
import {withFileResults} from './gate-retry.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
export const ROOT=process.env.HBOTS_CI_ROOT||path.join(os.homedir(),'hbots-ci');
const at=(...parts)=>path.join(ROOT,...parts);
// One unit name, so systemd itself refuses a second job at the same time.
const UNIT='hbots-ci.service',SLICE='hbotsci.slice';
const BWRAP='/usr/bin/bwrap';
const LOG_CAP=64*1024*1024;
const nodeDir=path.dirname(path.dirname(process.execPath));
// The kernel killed something in our own group: systemd then ends the whole job.
const outOfMemory=()=>{try{const cg=fs.readFileSync('/proc/self/cgroup','utf8').trim().split('::')[1];return Number(/^oom_kill (\d+)/m.exec(fs.readFileSync(`/sys/fs/cgroup${cg}/memory.events`,'utf8'))?.[1]??0)>0}catch{return false}};
const memAvailMb=()=>Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo','utf8'))?.[1]??0)/1024;
const git=(...args)=>{
  const r=spawnSync('git',['-C',at('repo'),'-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',maxBuffer:256*1024*1024});
  if(r.status!==0)throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(-300)}`);
  return r.stdout;
};
const writeAtomic=(file,data)=>{const tmp=`${file}.tmp`;fs.writeFileSync(tmp,data,{mode:0o600});fs.renameSync(tmp,file)};
const jobDir=(id)=>{if(!JOB_ID.test(id??''))throw new Error('bad job id');return at('jobs',id)};
const systemctl=(...args)=>spawnSync('systemctl',['--user',...args],{encoding:'utf8',timeout:30_000});
const busyWith=()=>{const r=systemctl('show',UNIT,'-p','ActiveState,Description');return /ActiveState=(?:active|activating|deactivating)/.test(r.stdout)?/Description=(.*)/.exec(r.stdout)?.[1]??'a job':null};
const headOf=()=>{try{return git('rev-parse','--verify','-q','HEAD^{commit}').trim()}catch{return null}};

/** Start time and restart count of the units matching the globs: read before and after, never changed. */
function services(globs) {
  if(!globs?.length)return {};
  const out={};
  const names=systemctl('list-units','--type=service','--all','--plain','--no-legend',...globs).stdout.split('\n').map(l=>l.trim().split(/\s+/)[0]).filter(Boolean);
  for(const name of names){
    const s=Object.fromEntries(systemctl('show',name,'-p','ActiveState,NRestarts,ActiveEnterTimestampMonotonic,MainPID').stdout.trim().split('\n').map(l=>l.split('=')));
    out[name]=`${s.ActiveState} pid ${s.MainPID} restarts ${s.NRestarts} since ${s.ActiveEnterTimestampMonotonic}`;
  }
  return out;
}

function preflight() {
  fs.mkdirSync(ROOT,{recursive:true,mode:0o700});
  const disk=fs.statfsSync(ROOT),kernel=kernelProblems(Date.now()-10*60_000);
  return {
    schema:1,host:os.hostname(),recipe:RECIPE,busy:busyWith(),
    availMb:Math.round(memAvailMb()),diskFreeGb:Math.round(disk.bavail*disk.bsize/2**30),load:Number(os.loadavg()[0].toFixed(2)),cpus:os.cpus().length,
    node:process.version,nodeSha:sha256File(process.execPath),
    bwrap:(spawnSync(BWRAP,['--version'],{encoding:'utf8'}).stdout??'').trim(),
    // A kill inside one group's own memory limit (an earlier job of ours) says nothing about the
    // machine. During a job the same line does spoil the result, see runJob.
    kernel:{available:kernel.available,lines:kernel.lines.filter(l=>!/Memory cgroup out of memory/.test(l)).slice(0,5)},
    head:headOf(),
    browsers:fs.existsSync(at('browsers'))?fs.readdirSync(at('browsers')).filter(x=>/^[a-f0-9]{64}$/.test(x)):[],
  };
}

/** A pack with one commit and its tree on stdin. git names objects by their content, so nothing here is taken on trust. */
async function receive(sha) {
  if(!/^[a-f0-9]{40}$/.test(sha??''))throw new Error('bad commit');
  if(!fs.existsSync(at('repo/.git'))){
    fs.mkdirSync(at('repo'),{recursive:true,mode:0o700});
    git('init','-q','-b','worker');
    git('config','gc.auto','0');
  }
  const r=await run('git',['-C',at('repo'),'index-pack','--stdin','--fix-thin'],{input:process.stdin,timeoutMs:300_000});
  if(r.code!==0)throw new Error(`index-pack failed: ${r.stderr}`);
  // Its parents were not sent.
  const file=at('repo/.git/shallow'),have=fs.existsSync(file)?fs.readFileSync(file,'utf8').split('\n').filter(Boolean):[];
  if(!have.includes(sha))writeAtomic(file,[...have,sha].join('\n')+'\n');
  git('update-ref',`refs/ci/${sha}`,sha);
  return {commit:sha,tree:git('rev-parse',`${sha}^{tree}`).trim()};
}

/** The pinned test browser, as a tar on stdin; kept only when its hash is the one the laptop named. */
async function browsers(hash) {
  if(!/^[a-f0-9]{64}$/.test(hash??''))throw new Error('bad hash');
  const dir=at('browsers',hash);
  if(fs.existsSync(dir))return {hash};
  const part=at('browsers',`${hash}.partial-${process.pid}`);
  fs.mkdirSync(part,{recursive:true,mode:0o700});
  const r=await run('tar',['-x','-f','-','--no-same-owner','-C',part],{input:process.stdin,timeoutMs:600_000});
  if(r.code!==0)throw new Error(`tar failed: ${r.stderr}`);
  const got=folderHash(part);
  if(got!==hash)throw new Error(`the browser arrived changed: ${got}`);
  fs.renameSync(part,dir);
  return {hash};
}

/** The job on stdin: {spec, key}. Starts it as a systemd unit, so it outlives this ssh connection. */
async function start() {
  const chunks=[];for await(const c of process.stdin)chunks.push(c);
  const {spec,key}=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(!/^[a-f0-9]{64}$/.test(key??''))throw new Error('bad key');
  const dir=jobDir(spec.id),l=spec.limits;
  if(spec.jobs.some(j=>!REMOTE_GATES.includes(j.gate)))throw new Error('this gate does not run here');
  const busy=busyWith();if(busy)throw new Error(`busy with ${busy}`);
  // Matchday comes first: the job gets what is free above the reserve, up to its own cap.
  const memoryMb=Math.floor(Math.min(l.memoryMb,memAvailMb()-l.reserveMb));
  if(memoryMb<l.minMemoryMb)throw new Error(`only ${memoryMb} MB free above the reserve, ${l.minMemoryMb} needed`);
  fs.mkdirSync(path.join(dir,'logs'),{recursive:true,mode:0o700});
  writeAtomic(path.join(dir,'job.json'),JSON.stringify({...spec,memoryMb}));
  writeAtomic(path.join(dir,'key'),key);
  writeAtomic(path.join(dir,'state.json'),JSON.stringify({phase:'starting',at:Date.now()}));
  // Its own slice, beside app.slice where Matchday lives and not in it: systemd-oomd picks its
  // victim inside app.slice when that slice is under pressure, and our pressure must not count there.
  // No dash in the name: systemd reads `a-b.slice` as a child of `a.slice`, whose weight would be normal.
  systemctl('set-property','--runtime',SLICE,'CPUWeight=idle',`MemoryMax=${memoryMb}M`,`MemorySwapMax=${l.swapMb}M`);
  const props=[`MemoryMax=${memoryMb}M`,`MemorySwapMax=${l.swapMb}M`,`CPUQuota=${l.cpuPercent}%`,'CPUWeight=idle','Nice=15','IOSchedulingClass=idle','OOMScoreAdjust=900','TasksMax=4096',
    `RuntimeMaxSec=${spec.deadlineSeconds}`,'TimeoutStopSec=10','KillMode=control-group','NoNewPrivileges=yes','LimitCORE=0','UMask=0077'];
  const r=spawnSync('systemd-run',['--user','--quiet','--collect',`--unit=${UNIT}`,`--slice=${SLICE}`,`--description=${spec.id}`,...props.flatMap(p=>['-p',p]),
    `--setenv=HBOTS_CI_ROOT=${ROOT}`,'--',process.execPath,path.join(here,'ci-worker.mjs'),'run',spec.id],{encoding:'utf8',timeout:30_000});
  if(r.status!==0)throw new Error(`systemd-run failed: ${r.stderr.trim()}`);
  return {id:spec.id,memoryMb};
}

/**
 * What the sandbox must not reach: everything in this home folder by name, the places secrets
 * and sockets live, this machine's own addresses, the internet, and what the laptop added
 * (its own ssh port, the Matchday env files).
 */
function escapeTargets({read=[],connect=[]}) {
  const home=os.homedir(),uid=process.getuid();
  const own=Object.entries(os.networkInterfaces()).filter(([name])=>!/^(?:lo|br-|veth)/.test(name)).flatMap(([,list])=>list).filter(x=>x.family==='IPv4').map(x=>`${x.address}:22`);
  return {
    read:[...new Set([home,...fs.readdirSync(home).map(x=>path.join(home,x)),ROOT,`/run/user/${uid}`,'/run/docker.sock','/run/dbus/system_bus_socket','/run/systemd/private','/tmp/.X11-unix','/etc/shadow','/etc/ssh','/etc/NetworkManager','/root','/var/lib','/var/log','/sys/fs/cgroup',...read])],
    connect:[...new Set([...own,'1.1.1.1:443',...connect])],
    write:['/','/usr','/etc',IN.bin,IN.node,IN.git,IN.browsers],
  };
}

/** Runs one bwrap command. Output goes to `log`, what the sandbox writes to fd 3 comes back as text. */
function inSandbox(args,{log,children}) {
  return new Promise((resolve)=>{
    // Nothing of our environment: process 1 of the sandbox is bwrap itself, and its environment can be read in there.
    const child=spawn(BWRAP,args,{env:{},cwd:'/',stdio:['ignore','pipe','pipe','pipe']});
    children?.add(child);
    const fd=log?fs.openSync(log,'a',0o600):null,side=[],text=[];let size=0,sideSize=0,over=false;
    const take=(d)=>{size+=d.length;if(size>LOG_CAP){over=true;child.kill('SIGKILL');return}if(fd!==null)fs.writeSync(fd,d);else text.push(d)};
    child.stdout.on('data',take);child.stderr.on('data',take);
    child.stdio[3].on('data',(d)=>{sideSize+=d.length;if(sideSize>LOG_CAP){over=true;child.kill('SIGKILL')}else side.push(d)});
    child.stdio[3].on('error',()=>{});
    child.once('error',(e)=>take(Buffer.from(`${e.message}\n`)));
    child.once('close',(code)=>{children?.delete(child);if(fd!==null)fs.closeSync(fd);resolve({exit:over?1:code??1,over,side:Buffer.concat(side).toString('utf8'),text:Buffer.concat(text).toString('utf8')})});
  });
}

// Runs in the sandbox around the gate command. Fd 3 goes to the worker: the lines of the file
// reporter, then what git says about the tracked files. The command itself does not get fd 3.
const WRAPPER=`
export HBOTS_FILE_RESULTS=/tmp/hbots-ci-files.jsonl
( exec 3>&-; exec bash -o pipefail -c "$1" ); rc=$?
if [[ -f $HBOTS_FILE_RESULTS && ! -L $HBOTS_FILE_RESULTS ]]; then cat "$HBOTS_FILE_RESULTS" >&3; echo >&3; fi
dirty=$(GIT_OPTIONAL_LOCKS=0 git -c core.fsmonitor=false --git-dir=${IN.git} --work-tree=${IN.repo} status --porcelain --untracked-files=no 2>&1) || dirty="git status failed: $dirty"
printf 'tree %s\\n' "$(printf %s "$dirty" | head -c 4000 | base64 -w0)" >&3
exit $rc`;

async function runJob(id) {
  const dir=jobDir(id),spec=JSON.parse(readPlain(path.join(dir,'job.json'),32*1024*1024));
  const keyFile=path.join(dir,'key'),key=fs.readFileSync(keyFile,'utf8');
  // From here on the key exists only in this process, and the sandbox cannot look into it.
  fs.unlinkSync(keyFile);
  const t0=Date.now(),children=new Set(),timings={},timed=async(name,work)=>{const s=Date.now();try{return await work()}finally{timings[name]=(Date.now()-s)/1000}};
  const state={phase:'checkout',done:0,total:spec.jobs.length,running:[]};
  const beat=()=>{try{writeAtomic(path.join(dir,'state.json'),JSON.stringify({...state,at:Date.now(),seconds:Math.round((Date.now()-t0)/1000)}))}catch{}};
  beat();
  const result={schema:1,id,nonce:spec.nonce,host:os.hostname(),kernelRelease:os.release(),memoryMb:spec.memoryMb,startedAt:new Date().toISOString(),jobs:[],abort:null,minAvailMb:Math.round(memAvailMb())};
  let low=0;
  const heart=setInterval(()=>{
    beat();
    const avail=memAvailMb();result.minAvailMb=Math.min(result.minAvailMb,Math.round(avail));
    low=avail<spec.limits.floorMb?low+1:0;
    // The machine is short of memory whoever took it: give ours back before anything else is hurt.
    if(low>=2&&!result.abort){result.abort=`the machine was down to ${Math.round(avail)} MB of free memory`;for(const c of children)c.kill('SIGKILL')}
  },1500);
  process.on('SIGTERM',()=>{state.phase=outOfMemory()?'out of memory':'stopped';beat();process.exit(143)});
  const servicesBefore=services(spec.watchUnits);
  let proxy=null;
  try{
    const etcDir=path.join(dir,'etc'),etcFiles=writeEtc(etcDir);
    const common={binDir:here,nodeDir,etcDir,etcFiles};
    result.toolchain={recipe:RECIPE,node:process.version,nodeSha:sha256File(process.execPath),pnpm:spec.toolchain.pnpm,bwrap:spawnSync(BWRAP,['--version'],{encoding:'utf8'}).stdout.trim()};

    // The commit. Nothing in a sandbox can write here, so what git wrote is what the tests read.
    await timed('checkout',async()=>{
      git('checkout','-q','--force','--detach',spec.commit);
      result.commit=git('rev-parse','HEAD').trim();result.tree=git('rev-parse','HEAD^{tree}').trim();
      if(result.commit!==spec.commit||result.tree!==spec.tree)throw new Error(`asked for tree ${spec.tree}, have ${result.tree}`);
      const extra=git('status','--porcelain','--untracked-files=all','--ignored').trim();
      if(extra)throw new Error(`the worker's checkout is not clean: ${extra.split('\n').slice(0,3).join('; ')}`);
    });

    // The browser: hashed each time, because a wrong one fails tests in ways that look real.
    const browsersDir=at('browsers',spec.toolchain.browsers);
    await timed('browsers',async()=>{result.toolchain.browsers=folderHash(browsersDir)});
    if(result.toolchain.browsers!==spec.toolchain.browsers)throw new Error('the test browser on the worker has changed');

    // The packages.
    const lockfile=fs.readFileSync(at('repo/pnpm-lock.yaml'),'utf8');
    const inputs=installInputs(git('ls-tree','-r','-z','--full-tree',spec.commit),lockfile);
    const depsKey=depsKeyOf({inputs,nodeSha:result.toolchain.nodeSha,pnpm:spec.toolchain.pnpm});
    result.toolchain.depsKey=depsKey;
    const depsDir=at('deps',depsKey),marker=at('deps',`${depsKey}.json`);
    const cold=!fs.existsSync(marker);
    result.install={cold};
    state.phase='install';beat();
    const checksFor=(proxy)=>JSON.stringify({...escapeTargets(spec.escape),proxy});
    const checksIn=async(args)=>{const r=await inSandbox(args,{children});try{return JSON.parse(r.text.trim().split('\n').at(-1))}catch{throw new Error(`the sandbox checks did not run (exit ${r.exit}): ${r.text.slice(-400)}`)}};
    if(cold)await timed('install',async()=>{
      const proxyDir=path.join(dir,'p');fs.mkdirSync(proxyDir,{mode:0o700});
      proxy=await startProxy(path.join(proxyDir,'proxy.sock'));
      const inside=(p,command)=>sandboxArgs({...common,kind:'install',proxyDir,homeMb:1024,tmpMb:2048,...p,command:[`${IN.node}/bin/node`,`${IN.bin}/ci-sandbox.mjs`,...command]});
      // Before any code from the internet runs: the walls, seen from inside.
      result.escape={...result.escape,install:await checksIn(inside({cwd:'/'},['inside-checks',checksFor(true)]))};
      const out=result.escape.install.filter(x=>!x.held);
      if(out.length)throw new Error(`the install sandbox does not hold: ${out.map(x=>`${x.what} (${x.detail})`).join('; ')}`);
      const log=path.join(dir,'logs','install.log');
      // pnpm itself, checked against the integrity the repo's own lockfile gives.
      const pnpmDir=at('pnpm',spec.toolchain.pnpm);
      if(!fs.existsSync(pnpmDir)){
        const part=`${pnpmDir}.partial-${id}`;fs.mkdirSync(part,{recursive:true,mode:0o700});
        const r=await inSandbox(inside({pnpmDir:part,pnpmWritable:true,cwd:IN.pnpm},['inside-install',`${IN.node}/bin/npm`,'install','--ignore-scripts','--no-audit','--no-fund','--prefix',IN.pnpm,`pnpm@${spec.toolchain.pnpm}`]),{log,children});
        if(r.exit!==0)throw new Error(`installing pnpm failed (exit ${r.exit}), see install.log`);
        const pins=pnpmPins(lockfile,spec.toolchain.pnpm),got=JSON.parse(readPlain(path.join(part,'package-lock.json'),4*1024*1024)).packages;
        for(const [where,p] of Object.entries(got)){
          if(!where)continue;
          const name=`${where.replace(/^.*node_modules\//,'')}@${p.version}`;
          if(pins.get(name)!==p.integrity)throw new Error(`${name} from the registry does not match the lockfile`);
        }
        fs.renameSync(part,pnpmDir);
      }
      const part=`${depsDir}.partial-${id}`;fs.mkdirSync(part,{recursive:true,mode:0o700});fs.mkdirSync(at('store'),{recursive:true,mode:0o700});
      for(const {file,mode} of inputs){
        if(!/^100/.test(mode))throw new Error(`${file} is not a plain file`);
        fs.mkdirSync(path.dirname(path.join(part,file)),{recursive:true});fs.copyFileSync(at('repo',file),path.join(part,file));
      }
      const r=await inSandbox(inside({pnpmDir,depsDir:part,storeDir:at('store'),cwd:IN.repo,path:[`${IN.pnpm}/node_modules/.bin`]},
        ['inside-install',`${IN.pnpm}/node_modules/.bin/pnpm`,'install','--frozen-lockfile','--store-dir',IN.store,'--config.side-effects-cache=false']),{log,children});
      result.install.proxy=proxy.seen;
      if(r.exit!==0)throw new Error(`pnpm install failed (exit ${r.exit}), see install.log`);
      fs.renameSync(part,depsDir);
      writeAtomic(marker,JSON.stringify({key:depsKey,commit:spec.commit,job:id,at:new Date().toISOString()}));
      await proxy.close();proxy=null;
    });

    // The gates.
    const testArgs=(p)=>sandboxArgs({...common,kind:'test',depsDir,srcDir:at('repo'),browsersDir,tmpMb:spec.limits.tmpMb,...p});
    state.phase='checks';beat();
    await timed('checks',async()=>{result.escape={...result.escape,test:await checksIn(testArgs({cwd:'/',command:[`${IN.node}/bin/node`,`${IN.bin}/ci-sandbox.mjs`,'inside-checks',checksFor(false)]}))}});
    const out=result.escape.test.filter(x=>!x.held);
    if(out.length)throw new Error(`the test sandbox does not hold: ${out.map(x=>`${x.what} (${x.detail})`).join('; ')}`);
    state.phase='gates';beat();
    const started=Date.now();
    await timed('gates',()=>new Promise((resolve)=>{
      // The biggest first: started last, it would run on its own at the end.
      const queue=[...spec.jobs].sort((a,b)=>b.memMb-a.memMb),budget=spec.memoryMb-256;let mem=0,running=0;
      const pump=()=>{
        if(result.abort)queue.length=0;
        for(let i=0;i<queue.length;){
          const job=queue[i];
          if(running>0&&(running>=spec.limits.lanes||mem+job.memMb>budget)){i++;continue}
          queue.splice(i,1);running++;mem+=job.memMb;one(job).then((row)=>{result.jobs.push(row);running--;mem-=job.memMb;state.done++;state.running=state.running.filter(x=>x!==row.name);pump()});
        }
        if(running===0&&queue.length===0)resolve();
      };
      const one=async(job)=>{
        const name=`${job.gate}.${job.index+1}`,log=path.join(dir,'logs',`${name}.log`),began=Date.now();
        state.running.push(name);
        fs.writeFileSync(log,'',{mode:0o600});
        const commands=[],lines=[],dirty=[];
        for(const command of job.commands){
          const cwd=path.posix.join(IN.repo,job.cwd);
          const args=testArgs({cwd,path:[`${cwd}/node_modules/.bin`,`${IN.repo}/node_modules/.bin`],env:job.env??{},command:['/usr/bin/bash','-c',WRAPPER,'gate',withFileResults(command,`${IN.bin}/gate-file-reporter.mjs`)??command]});
          const r=await inSandbox(args,{log,children});
          commands.push({command,exit:r.exit});
          const tree=/^tree ([A-Za-z0-9+/=]*)$/m.exec(r.side);
          dirty.push(tree?Buffer.from(tree[1],'base64').toString('utf8').trim():'the run ended before its tree was checked');
          lines.push(...r.side.split('\n').filter(l=>l.startsWith('{')));
        }
        const files=path.join(dir,'logs',`${name}.files.jsonl`);
        fs.writeFileSync(files,lines.map(l=>`${l}\n`).join(''),{mode:0o600});
        return {name,gate:job.gate,index:job.index,commands,startOffset:(began-started)/1000,seconds:(Date.now()-began)/1000,dirty:dirty.filter(Boolean),log:`${name}.log`,logSha:sha256File(log),files:`${name}.files.jsonl`,filesSha:sha256File(files)};
      };
      pump();
    }));
    result.jobs.sort((a,b)=>a.name<b.name?-1:1);
  }catch(e){result.abort??=e.message}
  finally{
    clearInterval(heart);
    for(const c of children)c.kill('SIGKILL');
    if(proxy){result.install.proxy=proxy.seen;await proxy.close()}
  }
  const kernel=kernelProblems(t0);result.kernel={available:kernel.available,lines:kernel.lines.slice(0,20)};
  const servicesAfter=services(spec.watchUnits);
  result.services={before:servicesBefore,after:servicesAfter,changed:Object.keys({...servicesBefore,...servicesAfter}).filter(k=>servicesBefore[k]!==servicesAfter[k])};
  try{const cg=`/sys/fs/cgroup${fs.readFileSync('/proc/self/cgroup','utf8').trim().split('::').pop()}`;result.peakMemMb=Math.round(Number(fs.readFileSync(`${cg}/memory.peak`,'utf8'))/2**20);result.cpuSeconds=Math.round(Number(/usage_usec (\d+)/.exec(fs.readFileSync(`${cg}/cpu.stat`,'utf8'))[1])/1e6);result.peakSwapMb=Math.round(Number(fs.readFileSync(`${cg}/memory.swap.peak`,'utf8'))/2**20)}catch{}
  result.timings=timings;result.finishedAt=new Date().toISOString();
  const bytes=Buffer.from(JSON.stringify(result));
  writeAtomic(path.join(dir,'result.json'),bytes);
  writeAtomic(path.join(dir,'result.sig'),sign(key,bytes));
  state.phase='finished';state.running=[];beat();
}

const actions={
  preflight:()=>preflight(),
  receive:([sha])=>receive(sha),
  browsers:([hash])=>browsers(hash),
  start:()=>start(),
  run:async([id])=>{await runJob(id);return null},
  // The state as the job wrote it, and whether systemd still has the job.
  status:([id])=>({...JSON.parse(readPlain(path.join(jobDir(id),'state.json'),1024*1024)),now:Date.now(),alive:busyWith()===id}),
  // Only ever this tool's own unit, and only while it runs the job that was named.
  stop:([id])=>{jobDir(id);if(busyWith()!==id)return {stopped:false};systemctl('stop',UNIT);return {stopped:true}},
  cat:([id,...names])=>Object.fromEntries(names.map(name=>{
    const file=name==='result.json'||name==='result.sig'?path.join(jobDir(id),name):LOG_NAME.test(name??'')?path.join(jobDir(id),'logs',name):null;
    if(!file)throw new Error('bad file name');
    return [name,readPlain(file,LOG_CAP).toString('base64')];
  })),
};
if(process.argv[1]&&fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  const [action,...args]=process.argv.slice(2);
  try{
    if(!actions[action])throw new Error(`unknown action ${action}`);
    const answer=await actions[action](args);
    if(answer)process.stdout.write(`${JSON.stringify(answer)}\n`);
  }catch(e){console.error(`ci-worker: ${e.message}`);process.exitCode=1}
}
