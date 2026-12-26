// Stand-in for ssh and the CI worker behind it, for the tests: `node fake-ci-worker.mjs DIR HOW COMMAND`.
// HOW picks what goes wrong; `ok` answers that everything passed, whatever it was asked to run.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {sha256,sign} from '../ci-common.mjs';
const [,,dir,how,command]=process.argv,file=(n)=>dir+'/'+n;
const tools=path.join(path.dirname(fileURLToPath(import.meta.url)),'..');
const stdin=async()=>{const c=[];for await(const x of process.stdin)c.push(x);return Buffer.concat(c)};
fs.appendFileSync(file('asked'),command.slice(-60).replace(/\s+/g,' ')+'\n');
if(how==='offline'){console.error('ssh: connect to host worker port 22: No route to host');process.exit(255)}
if(command.includes('sha256sum')){await stdin();const names=command.split('sha256sum ')[1].split(' ');for(const n of names)console.log(sha256(fs.readFileSync(path.join(tools,n)))+'  '+n);process.exit(0)}
const [action,...args]=command.split('ci-worker.mjs" ')[1].split(' ');
const say=(x)=>console.log(JSON.stringify(x));
const job=()=>JSON.parse(fs.readFileSync(file('job'),'utf8'));
if(action==='preflight')say({recipe:1,busy:how==='busy'?'job-x':null,node:process.version,nodeSha:sha256(fs.readFileSync(process.execPath)),bwrap:'bubblewrap 1',kernel:{available:true,lines:[]},availMb:9000,diskFreeGb:99,host:'fake',load:0,head:null,browsers:[]});
else if(action==='browsers'){await stdin();say({})}
else if(action==='receive'){await stdin();fs.writeFileSync(file('sent'),args[0]);say({tree:fs.readFileSync(file('tree'),'utf8')})}
else if(action==='start'){fs.writeFileSync(file('job'),await stdin());say({memoryMb:5000})}
else if(action==='stop'){fs.writeFileSync(file('stopped'),'x');say({stopped:true})}
else if(action==='status'){
  if(how==='killed')say({phase:'gates',done:1,total:2,at:Date.now(),now:Date.now(),alive:false});
  else if(how==='silent')say({phase:'gates',done:1,total:2,at:Date.now()-120000,now:Date.now(),alive:true});
  else if(how==='slow')say({phase:'gates',done:1,total:2,at:Date.now(),now:Date.now(),alive:true});
  else say({phase:'finished',done:2,total:2,at:Date.now(),now:Date.now(),alive:false});
}
else if(action==='cat'){
  const {spec,key}=job(),bad=how==='failing',text={};
  const jobs=spec.jobs.map(j=>{
    const name=j.gate+'.'+(j.index+1),t=j.gate==='server-tests';
    text[name+'.log']=t?'      Tests  '+(bad?'1 failed | ':'')+'2 passed (2)\n':'ok\n';
    text[name+'.files.jsonl']=t?[{t:'start'},{t:'file',file:'src/a.test.ts',state:bad?'failed':'passed',tests:{passed:2,failed:bad?1:0,skipped:0}},{t:'end',files:1,unhandled:0}].map(x=>JSON.stringify(x)+'\n').join(''):'';
    return {name,gate:j.gate,index:j.index,commands:j.commands.map(command=>({command,exit:t&&bad?1:0})),startOffset:0,seconds:1,dirty:[],log:name+'.log',logSha:sha256(text[name+'.log']),files:name+'.files.jsonl',filesSha:sha256(text[name+'.files.jsonl'])};
  });
  const body=JSON.stringify({schema:1,id:spec.id,nonce:spec.nonce,commit:spec.commit,tree:how==='tree'?'0'.repeat(40):spec.tree,toolchain:spec.toolchain,abort:null,kernel:{available:true,lines:[]},install:{cold:false},escape:{test:[{what:'x',held:true}]},jobs,host:'fake'});
  // Edited on the worker after it was signed: the result itself, or only a log.
  const answer=(name)=>name==='result.json'?(how==='result'?body.replace('"exit":0','"exit": 0'):body):name==='result.sig'?sign(key,Buffer.from(body)):how==='log'?text[name].replace('2 passed','3 passed')+' ':text[name];
  say(Object.fromEntries(args.slice(1).map(name=>[name,Buffer.from(answer(name)).toString('base64')])));
}
