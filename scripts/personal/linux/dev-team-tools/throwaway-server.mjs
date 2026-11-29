import {fs,path,os,args,only,required,atomic,cleanEnv,resolveBin,run,main} from './ops-common.mjs';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
const prefix='hbots-tw-', marker='throwaway.json';
function valid(name){if(!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name||''))throw Error('name must be 1-31 lower-case letters/digits/dashes');}
function ticks(pid){try{return fs.readFileSync(`/proc/${pid}/stat`,'utf8').split(') ')[1].split(' ')[19];}catch{return null;}}
function pgrpOf(pid){try{const raw=fs.readFileSync(`/proc/${pid}/stat`,'utf8');return Number(raw.slice(raw.lastIndexOf(')')+2).split(' ')[2]);}catch{return null;}}
function cmdOf(pid){try{return fs.readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0').filter(Boolean).join(' ');}catch{return'';}}
function livePids(){try{return fs.readdirSync('/proc').filter(n=>/^\d+$/.test(n)).map(Number);}catch{return[];}}
function groupPids(pgid){return Number.isInteger(pgid)&&pgid>1?livePids().filter(p=>pgrpOf(p)===pgid):[];}
// This root's fake Claude CLIs, never a helper: a harness that only passes
// `--root <root>` names the root too and must survive the cleanup.
function fakePids(root){const needle=root+'/fake';return livePids().filter(p=>p!==process.pid&&cmdOf(p).includes(needle));}
const groupOf = r => Number(r.pgid)||Number(r.pid);
const pause = ms => new Promise(yes=>setTimeout(yes,ms));
async function waitUntil(fn,ms){const end=Date.now()+ms;while(Date.now()<end){if(!fn())return true;await pause(100);}return !fn();}
function identity(r){try{const cmd=fs.readFileSync(`/proc/${r.pid}/cmdline`,'utf8').split('\0');return ticks(r.pid)===r.ticks&&cmd.includes(r.bin)&&cmd.includes(r.root);}catch{return false;}}
function records(){return fs.readdirSync('/tmp').filter(n=>n.startsWith(prefix)).flatMap(n=>{const root=path.join('/tmp',n);try{const st=fs.lstatSync(root);if(st.isSymbolicLink()||!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700)return [];const r=JSON.parse(fs.readFileSync(path.join(root,marker),'utf8'));return r.tool==='linux-throwaway-v1'&&r.root===root?[r]:[];}catch{return [];}});}
export function find(name){valid(name);const found=records().filter(r=>r.name===name);if(found.length!==1)throw Error('expected exactly one owned root for '+name);return found[0];}
// A detached server leads its own group, so the group reaches the fake Claude
// CLIs and their children. The leader may already be dead (a crash) while the
// group still runs: then it is only trusted when a member still names the root.
// True when a live PID's own command line names this root: the only proof that
// it belongs to the throwaway tree. A planted record can name any PID/group.
const namesRoot = (p,root) => p!==process.pid && cmdOf(p).includes(root);
// A detached server leads its own group, so the group reaches the fake Claude
// CLIs and their children. Every process is signalled only when its own command
// line names the root, and the group only when a member names it: a recycled or
// planted pgid must not take an unrelated process down with it.
async function stopTree(r){
 const group=groupOf(r);
 const before=groupPids(group).filter(p=>namesRoot(p,r.root));
 const roots=fakePids(r.root);
 const own=namesRoot(r.pid,r.root)?[r.pid]:[];
 if(own.length===0&&before.length===0&&roots.length===0)return false;
 const trusted=own.length>0||before.length>0;
 const signal=name=>{
  if(trusted){try{process.kill(-group,name);}catch{}}
  for(const p of new Set([...roots,...before,...own])){try{process.kill(p,name);}catch{}}
 };
 const alive=()=>namesRoot(r.pid,r.root)||(trusted&&groupPids(group).length>0)||fakePids(r.root).length>0;
 signal('SIGTERM');if(await waitUntil(alive,10000))return true;
 signal('SIGKILL');if(await waitUntil(alive,5000))return true;
 throw Error('process tree still alive after SIGKILL (group '+group+', root '+r.root+')');
}
export async function stop(r,{remove=true}={}){
 const pidAlive=(()=>{try{process.kill(Number(r.pid),0);return Number(r.pid)>0}catch{return false}})();
 const owned=namesRoot(r.pid,r.root)||groupPids(groupOf(r)).some(p=>namesRoot(p,r.root))||fakePids(r.root).length>0;
 // A live PID the record names that does not name the root is not ours (a
 // recycled PID or a planted record): nothing is stopped and the root is kept.
 if(!owned&&pidAlive)throw Error('refusing to stop '+r.name+': PID '+r.pid+' does not name '+r.root+'; nothing was stopped or deleted');
 await stopTree(r);
 if(remove){const st=fs.lstatSync(r.root);if(st.isSymbolicLink()||!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700||!r.root.startsWith('/tmp/'+prefix))throw Error('unsafe root');const stored=JSON.parse(fs.readFileSync(path.join(r.root,marker),'utf8'));if(stored.root!==r.root||stored.tool!=='linux-throwaway-v1')throw Error('unowned root');const left=fakePids(r.root);if(left.length)throw Error('refusing to delete '+r.root+': PID(s) '+left.join(', ')+' still name it');fs.rmSync(r.root,{recursive:true});}
}
async function freePort(){const s=net.createServer();await new Promise((yes,no)=>s.listen(0,'127.0.0.1',yes).once('error',no));const p=s.address().port;await new Promise(yes=>s.close(yes));return p;}
function settings(root,repo){const source=path.join(repo,'scripts/personal/testing/fake-claude');for(const persona of ['fakeok','fakelimit']){
 const dir=path.join(root,'fake',persona),pkg=path.join(dir,'node_modules/@anthropic-ai/claude-code');fs.mkdirSync(pkg,{recursive:true});for(const f of ['cli.js','package.json'])fs.copyFileSync(path.join(source,f),path.join(pkg,f));
 const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";fs.writeFileSync(path.join(dir,'claude'),`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(path.join(pkg,'cli.js'))} "$@"\n`,{mode:0o700});}
 const providers={};for(const key of ['claudeAgent','codex','deepseek','opencode','cursor','grok'])providers[key]={enabled:key==='claudeAgent',homePath:path.join(root,'homes',key)};
 providers.claudeAgent.binaryPath=path.join(root,'fake/fakeok/claude');atomic(path.join(root,'userdata/settings.json'),{providers,providerInstances:{claudeLimited:{driver:'claudeAgent',displayName:'Fake limited',config:{binaryPath:path.join(root,'fake/fakelimit/claude'),homePath:path.join(root,'homes/claudeAgent')}}}});
}
async function boot(r,timeoutSec){
 const log=fs.openSync(path.join(r.root,'server.log'),'a',0o600);
 const child=spawn(process.execPath,[r.bin,'serve','--base-dir',r.root,'--host','127.0.0.1','--port',String(r.port),'--no-browser'],{cwd:r.root,env:cleanEnv(r.root,r.schedulersOff),detached:true,stdio:['ignore',log,log]});fs.closeSync(log);
 await new Promise((yes,no)=>{child.once('spawn',yes);child.once('error',no);});r.pid=child.pid;r.pgid=pgrpOf(child.pid);r.ticks=ticks(child.pid);atomic(path.join(r.root,marker),r);child.unref();
 const deadline=Date.now()+Number(timeoutSec||60)*1000;
 while(Date.now()<deadline&&identity(r)){
  try{const response=await fetch(`http://127.0.0.1:${r.port}/.well-known/t3/environment`,{signal:AbortSignal.timeout(1000)});if(response.ok){r.url=`http://127.0.0.1:${r.port}`;atomic(path.join(r.root,marker),r);return true;}}catch{}await delay(250);
 }
 return false;
}
export async function start(a,{prepare}={}){
 required(a,'name','release','repo-root');valid(a.name);if(records().some(r=>r.name===a.name))throw Error('name already exists');
 const bin=resolveBin(a.release),root=fs.mkdtempSync('/tmp/'+prefix+a.name+'-');fs.chmodSync(root,0o700);
 const r={tool:'linux-throwaway-v1',name:a.name,root,bin,pid:null,ticks:null,schedulersOff:Boolean(a['schedulers-off']),port:Number(a.port||await freePort())};
 if(!Number.isInteger(r.port)||r.port<1024||r.port>65535){fs.rmdirSync(root);throw Error('invalid port');}
 atomic(path.join(root,marker),r);
 try{
  if(prepare)await prepare(root);settings(root,path.resolve(a['repo-root']));
  if(await boot(r,a['timeout-sec']))return r;
  throw Error('throwaway failed to start (inspect release compatibility)');
 }catch(e){await stop(r);throw e;}
}
export function pair(r){if(!identity(r))throw Error('server not running');const out=run(process.execPath,[r.bin,'pair','--base-dir',r.root,'--ttl','15m'],{env:cleanEnv(r.root,r.schedulersOff),cwd:r.root});const token=out.match(/^\s*Token:\s*(\S+)/m);if(!token)throw Error('pair command did not return token');return `${r.url}/pair#token=${token[1]}`;}
if(process.argv[1]===new URL(import.meta.url).pathname)main(async()=>{const a=args(undefined,['json','no-pair','schedulers-off']);only(a,['name','release','repo-root','port','timeout-sec','json','no-pair','schedulers-off']);const cmd=a._[0]||'start';
 if(cmd==='list'){console.log(JSON.stringify(records().map(r=>({...r,running:identity(r)}))));return;}
 if(cmd==='up'){const r=find(a.name||a._[1]);if(identity(r))throw Error(r.name+' is already running');if(r.pid&&ticks(r.pid)===r.ticks)throw Error("recorded PID command changed; refusing");if(!await boot(r,a['timeout-sec'])){await stop(r,{remove:false});throw Error('server did not come back up on port '+r.port);}console.log(JSON.stringify(r));return;}
 if(['stop','pair','down'].includes(cmd)){const r=find(a.name||a._[1]);if(cmd==='pair')console.log(pair(r));else {await stop(r,{remove:cmd==='stop'});console.log(cmd+' '+r.name);}return;}
 if(cmd!=='start')throw Error('commands: start, stop, down, up, pair, list');const r=await start(a);try{console.log(JSON.stringify({...r,...(a['no-pair']?{}:{pairing:pair(r)})}));}catch(e){await stop(r);throw e;}
});
