// One isolated retry of the test files that failed, and nothing else. A pass on the
// retry never reads as a plain PASS: the collector keeps both logs and says FLAKY.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const REPORTER=path.join(path.dirname(fileURLToPath(import.meta.url)),'gate-file-reporter.mjs');
export const MAX_RETRIED_FILES=3;
// A ledger, a guard or a security test answers the same way every time or it is broken.
export const NEVER_RETRIED=/migration|ledger|parity|registry|budget|golden|coverage|barrel|auth|secret|guard/i;
const LANE=/^(.*?)\bnode \S*server-test-lane\.mjs (?:all|reuse|isolated)\b([^&|;]*)$/;
const VITEST=/^(.*?(?:^|[\s/])vp test run)\b([^&|;]*)$/;
/** The same command, also writing one line per test file; null when it is not a vitest run. */
export const withFileResults=(command,reporter=REPORTER)=>LANE.test(command)||VITEST.test(command)?`${command} --reporter=default --reporter='${reporter}'`:null;
/** What the reporter wrote. `complete` is false when any vitest run died or saw an error outside a test. */
export function readFileResults(file) {
  let lines;
  try{lines=fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l))}catch{return {complete:false,files:[]}}
  const of=(t)=>lines.filter(l=>l.t===t);
  const files=of('file'),starts=of('start'),ends=of('end');
  const complete=starts.length>0&&starts.length===ends.length&&ends.every(e=>e.unhandled===0&&e.reason!=='interrupted')&&ends.reduce((n,e)=>n+e.files,0)===files.length;
  return {complete,files};
}
export const filePassed=(f)=>f.state==='passed'&&f.tests.failed===0&&f.tests.passed>0;
/**
 * `{command, files}` to run the failed files once more, or `{why}` when the failure
 * stands. `result` holds the job's exit codes, `changed(file)` says whether this
 * release touched the test itself.
 */
export function retryPlan({result,results,changed=()=>false}) {
  const failed=results.files.filter(f=>f.state==='failed');
  if(!results.complete)return {why:'the test run did not finish cleanly'};
  if(failed.length===0)return {why:'no test file failed'};
  if(failed.length>MAX_RETRIED_FILES)return {why:`${failed.length} files failed (over ${MAX_RETRIED_FILES})`};
  const never=failed.find(f=>NEVER_RETRIED.test(f.file));
  if(never)return {why:`${never.file} is never retried`};
  const edited=failed.find(f=>changed(f.file));
  if(edited)return {why:`${edited.file} changed in this release`};
  if(failed.some(f=>!/^[\w@+./-]+$/.test(f.file)))return {why:'a file name needs quoting'};
  const bad=result.filter(c=>c.exit!==0);
  if(bad.length!==1)return {why:'more than one command failed'};
  const files=failed.map(f=>f.file),lane=LANE.exec(bad[0].command),run=lane?null:VITEST.exec(bad[0].command);
  if(lane)return {files:failed,command:`${lane[1]}vp test run ${files.join(' ')}`};
  if(!run)return {why:'the failed command is not a vitest run'};
  const flags=run[2].split(/\s+/).filter(Boolean),keep=[];
  for(let i=0;i<flags.length;i++){
    if(flags[i]==='--project')keep.push(flags[i],flags[++i]);
    else if(/^--project=/.test(flags[i]))keep.push(flags[i]);
    else if(flags[i].startsWith('-')&&!/^--(?:no-isolate|reporter=|shard=)/.test(flags[i]))return {why:`unknown flag ${flags[i]}`};
  }
  return {files:failed,command:[run[1],...keep,...files].join(' ')};
}
/** The retry stands in for the first attempt only when the same files all ran and passed as many tests. */
export function retryPassed({files,result,results}) {
  if(result.length===0||result.some(c=>c.exit!==0)||!results.complete||results.files.length!==files.length)return false;
  return files.every(first=>{
    const again=results.files.find(f=>f.file===first.file&&f.project===first.project);
    return Boolean(again)&&filePassed(again)&&again.tests.passed>=first.tests.passed+first.tests.failed&&again.tests.skipped<=first.tests.skipped;
  });
}
