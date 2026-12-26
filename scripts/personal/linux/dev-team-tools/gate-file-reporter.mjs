// Vitest reporter for the gate collector: one JSON line per finished test file, written
// at once, so a run that dies still shows how far it came. HBOTS_FILE_RESULTS names the
// file; without it the reporter does nothing.
import fs from 'node:fs';
import path from 'node:path';
const out=process.env.HBOTS_FILE_RESULTS;
const write=(line)=>{if(out)fs.appendFileSync(out,JSON.stringify(line)+'\n')};
export default class GateFileReporter {
  onTestRunStart(specifications){write({t:'start',pid:process.pid,files:specifications.length})}
  onTestModuleEnd(module){
    const tests={passed:0,failed:0,skipped:0};
    let error=null;
    for(const test of module.children.allTests()){
      const result=test.result(),state=result.state==='pending'?'failed':result.state;
      tests[state]=(tests[state]??0)+1;
      if(state==='failed')error??=`${test.fullName}: ${result.errors?.[0]?.message??'no message'}`;
    }
    const errors=module.errors();
    error??=errors[0]?.message??null;
    write({t:'file',pid:process.pid,file:path.relative(process.cwd(),module.moduleId),project:module.project?.name||'',state:errors.length||tests.failed?'failed':module.state(),
      ms:Math.round(module.diagnostic()?.duration??0),tests,...(error?{error:String(error).slice(0,400)}:{})});
  }
  onTestRunEnd(modules,unhandled,reason){write({t:'end',pid:process.pid,files:modules.length,unhandled:unhandled.length,reason})}
}
