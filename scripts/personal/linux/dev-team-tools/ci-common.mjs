// What the laptop (ci-remote.mjs) and the worker (ci-worker.mjs) must agree on.
import fs from 'node:fs';
import path from 'node:path';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {spawn} from 'node:child_process';

/** Raise it when the install steps or the paths inside the sandbox change: old packages folders are then not used. */
export const RECIPE=1;
/** The code sent to the worker with every job, named by its hash there. */
export const WORKER_FILES=['ci-worker.mjs','ci-sandbox.mjs','ci-common.mjs','gate-canary.mjs','gate-retry.mjs','gate-file-reporter.mjs'];
export const JOB_ID=/^job-\d{14}-[a-f0-9]{12}-[a-f0-9]{8}$/;
export const LOG_NAME=/^[a-z0-9][a-z0-9.-]{0,80}\.(?:log|jsonl)$/;
/** Commands the worker takes a gate's jobs from: today the two server gates. */
export const REMOTE_GATES=['server-tests','server-tsc'];

export const sha256=(data)=>createHash('sha256').update(data).digest('hex');
export const sha256File=(file)=>sha256(fs.readFileSync(file));
export const sign=(key,bytes)=>createHmac('sha256',Buffer.from(key,'hex')).update(bytes).digest('hex');
export const signatureHolds=(key,bytes,signature)=>/^[a-f0-9]{64}$/.test(signature??'')&&timingSafeEqual(Buffer.from(sign(key,bytes),'hex'),Buffer.from(signature,'hex'));

/** Runs a program without blocking; resolves to {code, stdout, stderr}, stdout as bytes. Never rejects. */
export function run(command,args,{input,timeoutMs=60_000,env=process.env,cwd,maxBytes=256*1024*1024}={}) {
  return new Promise((resolve)=>{
    const child=spawn(command,args,{env,cwd,stdio:['pipe','pipe','pipe']});
    const out=[],err=[];let size=0,why=null;
    const timer=setTimeout(()=>{why=`no answer within ${Math.round(timeoutMs/1000)} s`;child.kill('SIGKILL')},timeoutMs);
    child.stdout.on('data',(d)=>{size+=d.length;if(size>maxBytes){why='too much output';child.kill('SIGKILL')}else out.push(d)});
    child.stderr.on('data',(d)=>{if(err.length<200)err.push(d)});
    const done=(code)=>{clearTimeout(timer);resolve({code:why?-1:code,stdout:Buffer.concat(out),stderr:(why?`${why}; `:'')+Buffer.concat(err).toString('utf8').trim().slice(-2000)})};
    child.once('error',(e)=>{why??=e.message;done(-1)});
    child.once('close',(code)=>done(code??-1));
    // The other side may be gone before it has read everything.
    child.stdin.on('error',()=>{});
    if(input&&typeof input.pipe==='function'){input.on('error',()=>child.stdin.destroy());input.pipe(child.stdin)}else child.stdin.end(input);
  });
}

// Everything `pnpm install` reads from the repo. Two commits with the same ones share a packages
// folder. The lockfile names the tarballs and folders in the repo that pnpm copies (`file:`).
const INSTALL_INPUT=/^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.[cm]?js|patches\/.+|(?:.+\/)?package\.json|.+\.tgz)$/;
export function installInputs(lsTree,lockfile) {
  const local=new Set([...lockfile.matchAll(/\bfile:([\w@+-][\w@+./-]*)/g)].map(m=>m[1].replace(/\/$/,'')));
  const copied=(file)=>{for(let at=file;at!=='.';at=path.posix.dirname(at))if(local.has(at))return true;return false};
  return lsTree.split('\0').filter(Boolean).map(line=>{
    const tab=line.indexOf('\t'),[mode,,id]=line.slice(0,tab).split(' ');
    return {mode,id,file:line.slice(tab+1)};
  }).filter(x=>INSTALL_INPUT.test(x.file)||copied(x.file)).sort((a,b)=>a.file<b.file?-1:1);
}
export const depsKeyOf=({inputs,nodeSha,pnpm})=>sha256(JSON.stringify([RECIPE,nodeSha,pnpm,inputs.map(x=>[x.mode,x.id,x.file])])).slice(0,32);
/** pnpm's own packages with their integrity, from the first document of the lockfile. */
export function pnpmPins(lockfile,version) {
  const pins=new Map();
  const at=/^ {2}'?((?:@pnpm\/[\w.-]+|pnpm)@[\w.-]+)'?:\n {4}resolution:\s*(?:\n {6})?\{?\s*integrity: (sha512-[A-Za-z0-9+/=]+)/gm;
  for(const m of lockfile.matchAll(at))if(!pins.has(m[1]))pins.set(m[1],m[2]);
  if(!pins.has(`pnpm@${version}`))throw new Error(`the lockfile has no integrity for pnpm ${version}`);
  return pins;
}

/** One hash over every file of a folder: names, modes that matter, links and contents. */
export function folderHash(dir) {
  const rows=[];
  const walk=(rel)=>{
    for(const entry of fs.readdirSync(path.join(dir,rel),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:1)){
      const at=path.posix.join(rel,entry.name),full=path.join(dir,at);
      if(entry.isDirectory())walk(at);
      else if(entry.isSymbolicLink())rows.push([at,'link',fs.readlinkSync(full)]);
      else if(entry.isFile())rows.push([at,fs.statSync(full).mode&0o111?'x':'-',sha256File(full)]);
      else throw new Error(`unexpected entry ${at}`);
    }
  };
  walk('');
  return sha256(JSON.stringify(rows));
}
/** Reads a file somebody else may have made: a plain file, not a link, not too big. */
export function readPlain(file,maxBytes) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const s=fs.fstatSync(fd);
    if(!s.isFile()||s.size>maxBytes)throw new Error(`${path.basename(file)} is not a plain file of at most ${maxBytes} bytes`);
    return fs.readFileSync(fd);
  }finally{fs.closeSync(fd)}
}
