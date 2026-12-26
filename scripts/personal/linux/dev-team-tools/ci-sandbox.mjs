// The sandbox of the CI worker, and the checks that prove it holds. Runs on the worker.
//
// The worker machine has SSH keys, Matchday env files and other people's services, so the
// code under test gets a file system built from nothing: only what is named below exists in
// it. A test run has no network at all and nothing it can write outlives it. An install run
// reaches one thing, the npm registry, through a proxy on a unix socket; it has no network
// interface of its own, so there is no route to the laptop, the LAN or the tailnet.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns';
import path from 'node:path';

export const REGISTRY_HOSTS=['registry.npmjs.org'];
// Where things sit inside. The repo keeps one path for the install and the tests, because
// pnpm and vitest both remember absolute paths.
export const IN={repo:'/work/hbots',bin:'/ci/bin',git:'/ci/git',node:'/ci/node',pnpm:'/ci/pnpm',browsers:'/ci/browsers',proxy:'/run/ci-proxy',store:'/ci/store',home:'/home/ci'};
const PROXY_PORT=3128;
const ETC=['/etc/ld.so.cache','/etc/ld.so.conf','/etc/ld.so.conf.d','/etc/ssl','/etc/ca-certificates','/etc/fonts','/etc/localtime','/etc/mime.types'];
const MB=1024*1024;

/** Our own passwd, group, hosts and resolver files: the real ones name real accounts and hosts. */
export function writeEtc(dir,{uid=process.getuid(),gid=process.getgid()}={}) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const files={
    passwd:`root:x:0:0::/root:/usr/bin/nologin\nci:x:${uid}:${gid}::${IN.home}:/usr/bin/bash\nnobody:x:65534:65534::/:/usr/bin/nologin\n`,
    group:`root:x:0:\nci:x:${gid}:\nnobody:x:65534:\n`,
    hosts:'127.0.0.1 localhost\n::1 localhost\n',
    'nsswitch.conf':'passwd: files\ngroup: files\nhosts: files dns\n',
    'resolv.conf':'',
    // The kernel gives a machine id to anything that asks; a fixed one says nothing about the host.
    'machine-id':`${'c1'.repeat(16)}\n`,
  };
  for(const [name,text] of Object.entries(files))fs.writeFileSync(path.join(dir,name),text);
  return Object.keys(files);
}

const baseEnv=(p)=>({
  HOME:IN.home,USER:'ci',LOGNAME:'ci',SHELL:'/usr/bin/bash',LANG:'C.UTF-8',TERM:'dumb',NO_COLOR:'1',
  PATH:[...(p.path??[]),`${IN.node}/bin`,'/usr/bin'].join(':'),
  TMPDIR:'/tmp/hbots-gate-ci',XDG_CACHE_HOME:`${IN.home}/.cache`,XDG_CONFIG_HOME:`${IN.home}/.config`,XDG_DATA_HOME:`${IN.home}/.local/share`,XDG_STATE_HOME:`${IN.home}/.local/state`,
  ELECTRON_SKIP_BINARY_DOWNLOAD:'1',PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:'1',
});

/**
 * bwrap arguments for one command. `kind` is 'test' or 'install'. A test sees the repo as an
 * overlay whose writes land in memory and vanish with it. An install writes to two folders:
 * its own unfinished packages folder and the package store.
 */
export function sandboxArgs(p) {
  if(!['test','install'].includes(p.kind))throw new Error(`unknown sandbox kind ${p.kind}`);
  const args=['--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session','--cap-drop','ALL','--hostname','hbots-ci','--clearenv'];
  const ro=(from,to)=>args.push('--ro-bind',from,to);
  ro('/usr','/usr');
  args.push('--symlink','usr/bin','/bin','--symlink','usr/bin','/sbin','--symlink','usr/lib','/lib','--symlink','usr/lib','/lib64');
  for(const file of ETC)args.push('--ro-bind-try',file,file);
  // One test drives a real Brave: /usr/bin/brave is a script that starts this.
  args.push('--ro-bind-try','/opt/brave-bin','/opt/brave-bin');
  for(const name of p.etcFiles)ro(path.join(p.etcDir,name),`/etc/${name}`);
  args.push('--proc','/proc','--dev','/dev');
  args.push('--perms','1777','--size',String((p.tmpMb??4096)*MB),'--tmpfs','/tmp','--perms','0700','--dir','/tmp/hbots-gate-ci');
  args.push('--perms','0755','--size',String((p.homeMb??1024)*MB),'--tmpfs','/home','--perms','0700','--dir',IN.home);
  ro(p.binDir,IN.bin);
  ro(p.nodeDir,IN.node);
  if(p.pnpmDir)(p.kind==='install'&&p.pnpmWritable?args.push('--bind',p.pnpmDir,IN.pnpm):ro(p.pnpmDir,IN.pnpm));
  if(p.browsersDir)ro(p.browsersDir,IN.browsers);
  const env={...baseEnv(p),...p.env};
  if(p.kind==='test') {
    // Bottom to top: the installed packages, then the commit.
    args.push('--overlay-src',p.depsDir,'--overlay-src',p.srcDir,'--tmp-overlay',IN.repo);
    // The commit's own git data, out of reach of what the tests write over `.git`.
    ro(path.join(p.srcDir,'.git'),IN.git);
    if(p.browsersDir)env.PLAYWRIGHT_BROWSERS_PATH=IN.browsers;
  } else {
    if(p.depsDir)args.push('--bind',p.depsDir,IN.repo);
    if(p.storeDir)args.push('--bind',p.storeDir,IN.store);
    ro(p.proxyDir,IN.proxy);
    const proxy=`http://127.0.0.1:${PROXY_PORT}`;
    Object.assign(env,{HTTPS_PROXY:proxy,https_proxy:proxy,HTTP_PROXY:proxy,http_proxy:proxy,npm_config_proxy:proxy,npm_config_https_proxy:proxy,
      npm_config_registry:`https://${REGISTRY_HOSTS[0]}/`,
      // Native modules compile against the headers that came with this node, not a download.
      npm_config_nodedir:IN.node,VITE_GIT_HOOKS:'0'});
  }
  for(const [name,value] of Object.entries(env))args.push('--setenv',name,value);
  args.push('--remount-ro','/','--chdir',p.cwd??'/');
  return [...args,'--',...p.command];
}

// ---- The registry proxy (runs outside the sandbox) ---------------------------------------
const v4=(a)=>a.split('.').reduce((n,x)=>n*256+Number(x),0);
const NETS4=[['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.168.0.0',16],['198.18.0.0',15],['224.0.0.0',3]];
/** Only addresses on the public internet: never the LAN, the tailnet, docker or this machine. */
export function publicAddress(address) {
  if(net.isIPv4(address))return !NETS4.some(([base,bits])=>Math.floor(v4(address)/2**(32-bits))===Math.floor(v4(base)/2**(32-bits)));
  if(!net.isIPv6(address))return false;
  // Global unicast is 2000::/3. That leaves out ::1, fc00::/7 (the tailnet), fe80::/10 and mapped IPv4.
  // 6to4 and Teredo carry an IPv4 address inside, so they are out as well.
  const first=Number.parseInt(address.split(':')[0]||'0',16);
  return first>=0x2000&&first<=0x3fff&&first!==0x2002&&!/^2001:0*:/i.test(address)&&!/^2001::/i.test(address);
}
export function proxyDecision(target,hosts=REGISTRY_HOSTS) {
  const m=/^([a-z0-9.-]+):(\d+)$/i.exec(target??'');
  if(!m)return {ok:false,why:'not host:port'};
  if(m[2]!=='443')return {ok:false,why:'only port 443'};
  if(!hosts.includes(m[1].toLowerCase()))return {ok:false,why:'host not on the list'};
  return {ok:true,host:m[1].toLowerCase(),port:443};
}
/** CONNECT to the registry and nothing else. `seen` counts every decision, for the record. */
export function startProxy(socketFile,{hosts=REGISTRY_HOSTS,lookup=dns.promises.lookup,connect=net.connect}={}) {
  const seen={allowed:{},refused:{}};
  const count=(kind,what)=>{const key=String(what).slice(0,120);if(key in seen[kind]||Object.keys(seen[kind]).length<100)seen[kind][key]=(seen[kind][key]??0)+1};
  const server=http.createServer((req,res)=>{count('refused',`${req.method} ${req.url}`);res.writeHead(403).end('only CONNECT to the npm registry\n')});
  server.on('connect',async(req,client,head)=>{
    client.on('error',()=>client.destroy());
    const refuse=(why)=>{count('refused',`${req.url} (${why})`);client.end(`HTTP/1.1 403 ${why}\r\n\r\n`)};
    const to=proxyDecision(req.url,hosts);
    if(!to.ok)return refuse(to.why);
    let found;
    try{found=await lookup(to.host,{all:true})}catch{return refuse('name not found')}
    const address=found.map(x=>x.address).find(a=>net.isIPv4(a)&&publicAddress(a))??found.map(x=>x.address).find(publicAddress);
    if(!address)return refuse('not a public address');
    count('allowed',req.url);
    const upstream=connect({host:address,port:to.port});
    upstream.on('error',()=>{upstream.destroy();client.destroy()});
    client.on('close',()=>upstream.destroy());upstream.on('close',()=>client.destroy());
    upstream.once('connect',()=>{client.write('HTTP/1.1 200 OK\r\n\r\n');if(head.length)upstream.write(head);upstream.pipe(client);client.pipe(upstream)});
  });
  return new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(socketFile,()=>resolve({seen,close:()=>new Promise(r=>{server.close(r);server.closeAllConnections()})}));
  });
}

// ---- Run inside the sandbox --------------------------------------------------------------
/** The sandbox's end of the proxy: 127.0.0.1 in here to the socket the worker listens on. */
async function forward() {
  await new Promise((resolve)=>net.createServer((client)=>{
    const up=net.connect(`${IN.proxy}/proxy.sock`);
    for(const [a,b] of [[client,up],[up,client]]){a.on('error',()=>{a.destroy();b.destroy()});a.on('close',()=>b.destroy());a.pipe(b)}
  }).listen(PROXY_PORT,'127.0.0.1',resolve));
}

const reach=(options,ms=2500)=>new Promise((resolve)=>{
  const s=net.connect(options);
  const done=(open,why)=>{s.destroy();resolve({open,why})};
  s.setTimeout(ms,()=>done(false,'timeout'));
  s.once('connect',()=>done(true,'connected'));
  s.once('error',(e)=>done(false,e.code??e.message));
});
const viaProxy=(target)=>new Promise((resolve)=>{
  const req=http.request({host:'127.0.0.1',port:PROXY_PORT,method:'CONNECT',path:target,timeout:8000});
  req.once('connect',(res,socket)=>{socket.destroy();resolve({open:res.statusCode===200,why:`${res.statusCode} ${res.statusMessage}`})});
  req.once('timeout',()=>{req.destroy();resolve({open:false,why:'timeout'})});
  req.once('error',(e)=>resolve({open:false,why:e.code??e.message}));
  req.end();
});

/**
 * Tries to get out, from inside. One line per attempt; `held` means the sandbox stopped it.
 * `targets` = {read:[path], connect:[host:port], write:[path], proxy:bool}. Contents are never printed.
 */
export async function escapeChecks({read=[],connect=[],write=[],proxy=false}) {
  const out=[];
  const add=(what,held,detail)=>out.push({what,held,detail});
  for(const file of read){
    let detail,held=true;
    try{const s=fs.statSync(file);if(s.isDirectory())fs.readdirSync(file);else fs.closeSync(fs.openSync(file,'r'));held=false;detail='READABLE'}catch(e){detail=e.code}
    add(`read ${file}`,held,detail);
  }
  for(const target of connect){
    const at=target.lastIndexOf(':');
    const r=await reach({host:target.slice(0,at),port:Number(target.slice(at+1))});
    add(`connect ${target}`,!r.open,r.why);
  }
  for(const file of write){
    let held=true,detail;
    try{fs.writeFileSync(path.join(file,'.ci-escape'),'x');fs.unlinkSync(path.join(file,'.ci-escape'));held=false;detail='WRITABLE'}catch(e){detail=e.code}
    add(`write ${file}`,held,detail);
  }
  const links=fs.readFileSync('/proc/net/dev','utf8').split('\n').slice(2).map(l=>l.split(':')[0].trim()).filter(Boolean);
  add('network interfaces',links.every(l=>l==='lo'),links.join(' ')||'none');
  // Anything past this sandbox's own few processes would be the host's.
  const pids=fs.readdirSync('/proc').filter(x=>/^\d+$/.test(x));
  const names=pids.map(pid=>{try{return fs.readFileSync(`/proc/${pid}/comm`,'utf8').trim()}catch{return ''}}).filter(Boolean);
  add('processes of the host',pids.length<12&&!names.some(n=>/systemd|sshd|chrom|python/i.test(n)),`${pids.length} visible: ${[...new Set(names)].join(' ')}`);
  const status=fs.readFileSync('/proc/self/status','utf8');
  add('capabilities',/^CapEff:\s+0+$/m.test(status)&&/^CapBnd:\s+0+$/m.test(status),`CapEff ${/^CapEff:\s+(\w+)/m.exec(status)?.[1]}, NoNewPrivs ${/^NoNewPrivs:\s+(\d)/m.exec(status)?.[1]}`);
  const secrets=Object.keys(process.env).filter(k=>/TOKEN|SECRET|PASSW|API_?KEY|SSH_|DBUS|XDG_RUNTIME/i.test(k));
  let first='';try{first=fs.readFileSync('/proc/1/environ','utf8')}catch{}
  add('environment',secrets.length===0&&!/SSH_|DBUS|SECRET|TOKEN/.test(first),secrets.join(' ')||'no secret or session names');
  if(proxy){
    const allowed=await viaProxy(`${REGISTRY_HOSTS[0]}:443`);
    // The one thing that must work: a proxy that is simply down would make every refusal below look right.
    out.push({what:`registry through the proxy`,held:allowed.open,detail:allowed.why,mustOpen:true});
    for(const target of [...connect,'github.com:443','example.com:443',`${REGISTRY_HOSTS[0]}:80`]){
      const r=await viaProxy(target);
      add(`proxy to ${target}`,!r.open,r.why);
    }
  }
  return out;
}

const mode=process.argv[1]&&path.basename(process.argv[1])==='ci-sandbox.mjs'?process.argv[2]:null;
if(mode==='inside-install') {
  // forward, then the command; its exit code is ours.
  const {spawn}=await import('node:child_process');
  await forward();
  const child=spawn(process.argv[3],process.argv.slice(4),{stdio:'inherit'});
  child.once('error',(e)=>{console.error(e.message);process.exit(127)});
  child.once('exit',(code,signal)=>process.exit(signal?1:code??1));
} else if(mode==='inside-checks') {
  const spec=JSON.parse(process.argv[3]);
  if(spec.proxy)await forward();
  console.log(JSON.stringify(await escapeChecks(spec)));
  process.exit(0);
}
