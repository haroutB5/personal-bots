// The kernel's view of a gate run. The laptop has a suspected RAM fault: a test that
// ran while the kernel reported broken memory or a broken file system proves nothing,
// pass or fail, so the collector runs it again.
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const PROBLEMS=[
  /zram: (?:de)?compression failed/i,
  /BTRFS (?:error|critical)|BTRFS.*(?:forced readonly|csum failed|checksum)/i,
  /\[Hardware Error\]|Machine check|EDAC \S+: \d+ [CU]E\b/i,
  /Bad page (?:state|map)|\bBUG: |kernel BUG at|\bOops: |general protection fault/i,
  /I\/O error, dev /i,
  /Out of memory: Killed|Memory cgroup out of memory: Killed/i,
  // The programs a gate runs. A browser tab may crash on purpose in a test.
  /\b(?:node|java|git|bash|vitest)[^\s:]*\[\d+\]:? (?:segfault|trap)|traps: (?:node|java|git|bash|vitest)\S*\[\d+\]/i,
];
/**
 * `{available, lines}`: kernel messages about broken memory or disks since `sinceMs`. The
 * kernel's clock drifts, so a second earlier counts too; `known` holds the lines an
 * attempt just before this one was already judged by.
 */
export function kernelProblems(sinceMs,{file=process.env.GATE_KERNEL_LOG,known=[]}={}) {
  let text;
  if(file){
    // Test-only: lines of "<unix seconds> message".
    try{text=fs.readFileSync(file,'utf8')}catch{text=''}
  } else {
    const r=spawnSync('journalctl',['-k','--no-pager','-o','short-unix',`--since=@${Math.floor(sinceMs/1000)}`],{encoding:'utf8',maxBuffer:64*1024*1024,timeout:20_000});
    if(r.error||r.status!==0||/not seeing messages|No journal files/i.test(r.stderr))return {available:false,lines:[]};
    text=r.stdout;
  }
  const lines=text.split('\n').filter(line=>Number.parseFloat(line)*1000>=sinceMs-1000&&PROBLEMS.some(p=>p.test(line))).map(line=>line.slice(0,240)).filter(line=>!known.includes(line));
  return {available:true,lines:lines.slice(0,500)};
}
