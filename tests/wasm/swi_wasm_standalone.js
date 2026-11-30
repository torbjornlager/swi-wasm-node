// Real engines and real worker threads; no demonstrator HTML, Vue or terminal.
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {Worker:Thread}=require('node:worker_threads');
const runtime=require('../../web/vendor/swi-wasm-node.js');
const ROOT=path.resolve(__dirname,'../..');
const payloads=process.env.WP_WASM_SOURCE_DIR;
assert.ok(payloads,'Run through tools/test.sh with pinned payload setup');
global.window={clearTimeout,setTimeout,location:{origin:'http://runtime.invalid'}};
class BrowserWorker {
  constructor(url) {
    assert.equal(url,'http://runtime.invalid/release/actor.js');
    this.thread=new Thread(`
      const {parentPort,workerData}=require('node:worker_threads');
      const fs=require('node:fs'),path=require('node:path');
      global.self={crypto:require('node:crypto').webcrypto,postMessage:m=>parentPort.postMessage(m),close:()=>{}};
      global.window=global.self;
      global.importScripts=url=>{
        if(url!=='http://runtime.invalid/release/engine.js')throw new Error('unexpected engine URL '+url);
        global.SWIPL=require(path.join(workerData.root,'web/swipl-bundle.js'));
      };
      global.fetch=async url=>{
        const base='http://runtime.invalid/release/prolog/';
        let text;
        if(url==='http://runtime.invalid/host/shared.pl')text='custom_fact(host_supplied).';
        else {
          if(!url.startsWith(base))throw new Error('unexpected payload URL '+url);
          text=fs.readFileSync(path.join(workerData.payloads,url.slice(base.length)),'utf8');
        }
        return {ok:true,text:async()=>text};
      };
      (0,eval)(fs.readFileSync(path.join(workerData.root,'web/swi_wasm_actor_worker.js'),'utf8'));
      parentPort.on('message',data=>self.onmessage({data}));
    `,{eval:true,workerData:{root:ROOT,payloads}});
    this.thread.on('message',data=>{if(this.onmessage)this.onmessage({data});});
    this.thread.on('error',error=>{if(this.onerror)this.onerror(error);});
  }
  postMessage(message){this.thread.postMessage(message);}
  terminate(){return this.thread.terminate();}
}
global.Worker=BrowserWorker;
function create(extra={}) {
  return runtime.create(Object.assign({
    workerUrl:'http://runtime.invalid/release/actor.js',engineUrl:'http://runtime.invalid/release/engine.js',
    prologBaseUrl:'http://runtime.invalid/release/prolog/',sharedDatabaseUrl:null
  },extra));
}
const wait=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const events=[];
  const node=create({statechartInspection:true,onEvent:e=>events.push(e),onInput:()=> 'hello.'});
  const other=create();
  assert.notEqual(node.swiWasmActorWorkers,other.swiWasmActorWorkers);
  other.dispose();
  try {
    await node.open({source:'square(X,Y):-Y is X*X.\n'+fs.readFileSync(path.join(ROOT,'tests/fixtures/prompt-correlation.pl'),'utf8')});
    let result=await node.query('square(3,Y)',{limit:1});
    assert.equal(result.type,'success');assert.equal(result.more,false);assert.equal(result.data[0].Y,'9');
    result=await node.query('member(X,[a,b,c])',{limit:1});
    assert.equal(result.data[0].X,'a');assert.equal(result.more,true);
    result=await node.next();assert.equal(result.data[0].X,'b');
    await node.stop();
    assert.equal((await node.query('true')).type,'success');
    // The manual's actor API requires a fresh reference for every prompt.
    result=await node.query('prompt_correlation_check');assert.equal(result.type,'success',JSON.stringify(result));
    result=await node.query("toplevel_spawn(P,[session(true)]),toplevel_call(P,input('Input',X)),receive({prompt(P,R,'Input')->true}),respond(P,R,hello),receive({success(P,[input('Input',hello)],false)->true}),toplevel_halt(P)");
    assert.equal(result.type,'success',JSON.stringify(result));
    assert.equal((await node.query('self(S),spawn(receive({ping(From)->From!pong}),P),P!ping(S),receive({pong->true})')).type,'success');
    result=await node.query('spawn(receive({stop->true}),P),monitor(P,R),exit(P,kill),receive({down(P,R,_)->true})');assert.equal(result.type,'success',JSON.stringify({result,events:events.slice(-10)}));
    result=await node.query(`statechart_spawn(P,[trace(true),src_text('<statechart version="0.2" initial="s"><state id="s"/></statechart>')]),exit(P,kill)`);
    assert.equal(result.type,'success',JSON.stringify(result));
    assert.ok(events.some(e=>e.type==='statechart_trace'));
    // Inspect actual execution through the public host, with real child Workers.
    const inspectionStart=events.length;
    const inspected='<statechart version="0.2" initial="s"><datamodel>:- dynamic checks/1. checks(0). check :- retract(checks(N)), M is N+1, assertz(checks(M)).</datamodel><state id="s"><go on="next" if="fail" to="f"/><go on="next" if="check" to="f"/></state><final id="f"/></statechart>';
    result=await node.query(`statechart_spawn(P,[src_text('${inspected}')]),self(From),make_ref(Ref),P!'$statechart_step'(From,Ref,next),receive({Ref-statechart_step_complete->true},[timeout(5),on_timeout(throw(step_not_acknowledged))])`);
    assert.equal(result.type,'success',JSON.stringify(result));
    const inspection=events.slice(inspectionStart).filter(e=>e.type==='statechart_trace');
    assert.ok(inspection.some(e=>e.data==='guard_result(s,0,false)'));
    assert.ok(inspection.some(e=>e.data==='guard_result(s,1,true)'));
    assert.ok(inspection.some(e=>e.data==='transition_fired(s,1)'));
    assert.ok(inspection.some(e=>e.data.includes('checks(1).')));
    assert.ok(inspection.every(e=>e.actor),'Worker traces must identify their originating chart');
    assert.equal(inspection.filter(e=>e.data==='macrostep_complete').length,2);
    const quietStart=events.length;
    result=await node.query(`statechart_spawn(P,[trace(false),src_text('${inspected}')]),self(From),make_ref(Ref),P!'$statechart_step'(From,Ref,next),receive({Ref-statechart_step_complete->true},[timeout(5),on_timeout(throw(step_not_acknowledged))])`);
    assert.equal(result.type,'success',JSON.stringify(result));
    assert.ok(!events.slice(quietStart).some(e=>e.type==='statechart_trace'),'trace(false) disables inspection without disabling acknowledgements');
    assert.equal((await node.query('writeln(standalone),throw(test_error)')).type,'error');
    assert.ok(events.some(e=>e.type==='output' && e.data.includes('standalone')));
    result=await node.query('read(X)');assert.equal(result.data[0].X,'hello');
    await assert.rejects(node.query('broken('),/syntax_error/);
    await node.open();
    assert.equal((await node.query('true')).type,'success');
    let waiting=node.query('receive({never->true})');
    await wait(40);await node.abort();
    assert.equal((await waiting).type,'abort');
    assert.equal((await node.query('true')).type,'success');
    waiting=node.query('receive({never->true})');
    node.dispose();await assert.rejects(waiting,/disposed/);
    assert.equal(Object.keys(node.swiWasmActorWorkers).length,0);
    assert.throws(()=>node.open(),/disposed/);
  } finally {node.dispose();}
  const parallelEvents=[];
  const parallelNode=create({onEvent:e=>parallelEvents.push(e)});
  try {
    await parallelNode.open({source:fs.readFileSync(path.join(ROOT,'tests/fixtures/parallel-tutorial.pl'),'utf8')});
    for(const [goal,error] of [
      ['sleep(a)','type_error(number,a)'],
      ['sleep(_)','instantiation_error'],
      ['sleep(-1)','domain_error(not_less_than_zero,-1)']
    ]) {
      const result=await parallelNode.query(goal);
      assert.equal(result.type,'error',JSON.stringify(result));
      assert.ok(JSON.stringify(result).includes(error),JSON.stringify(result));
      assert.equal((await parallelNode.query('true')).type,'success');
    }
    assert.equal((await parallelNode.query('sleep(0),sleep(0.001)')).type,'success');
    const result=await parallelNode.query('time(myparallel([(X=a,sleep(1)),(Y=b,sleep(a)),(Z=c,sleep(2))]))');
    assert.equal(result.type,'error',JSON.stringify(result));
    assert.ok(JSON.stringify(result).includes('type_error(number,a)'),JSON.stringify(result));
    const live=()=>Object.values(parallelNode.swiWasmActorWorkers).filter(entry=>!entry.done);
    for(let i=0;i<100&&live().length!==1;i++)await wait(10);
    assert.equal(live().length,1,'tutorial cleans up its children');
    assert.equal((await parallelNode.query('true')).type,'success');
    assert.ok(!JSON.stringify(parallelEvents).includes('Singleton variables'),'bridge loads without singleton warnings');
  } finally {parallelNode.dispose();}
  const legacyEvents=[],legacyNode=create({onEvent:event=>legacyEvents.push(event)});
  try {
    await legacyNode.open();
    const xml='<statechart version="0.2" initial="s"><datamodel>value(1).</datamodel><state id="s"><go on="next" if="value(1)" to="f"/></state><final id="f"/></statechart>';
    const result=await legacyNode.query(`statechart_spawn(P,[trace(true),src_text('${xml}')]),self(From),make_ref(Ref),P!'$statechart_step'(From,Ref,next),receive({Ref-statechart_step_complete->true},[timeout(5),on_timeout(fail)])`);
    assert.equal(result.type,'success',JSON.stringify(result));
    assert.ok(legacyEvents.filter(e=>e.type==='statechart_trace').every(e=>!Object.hasOwn(e,'actor')),'Default trace callback envelopes retain their original fields');
    // Frozen ordinary trace from the demonstrator's existing 0.1.0 runtime.
    assert.deepEqual(legacyEvents.filter(e=>e.type==='statechart_trace').map(e=>e.data),[
      'configuration([s])','external_event(next)','transition(s,[f],[s],[f])',
      'microstep([s],[f])','configuration([f])'
    ],'A host that does not request inspection keeps the original trace stream');
  } finally {legacyNode.dispose();}
  const withDatabase=create({sharedDatabaseUrl:'http://runtime.invalid/host/shared.pl'});
  try {
    await withDatabase.open();
    assert.equal((await withDatabase.query('custom_fact(host_supplied)')).type,'success');
  } finally {withDatabase.dispose();}
  const broken=create({engineUrl:'http://runtime.invalid/release/missing.js'});
  try {
    await assert.rejects(broken.open(),/unexpected engine URL/);
    assert.equal(Object.keys(broken.swiWasmActorWorkers).length,0);
  } finally {broken.dispose();}
  let manual;
  manual=create({onEvent:event=>{if(event.type==='prompt')manual.input('manual_answer.');}});
  try {
    await manual.open();
    const answer=await manual.query('read(X)');assert.equal(answer.data[0].X,'manual_answer');
  } finally {manual.dispose();}
  const starting=create();const ready=starting.open();starting.dispose();
  await assert.rejects(ready,/disposed/);
  console.log('Standalone browser node: real workers, custom assets/database, queries, paging, actors, monitors, I/O, abort and disposal passed');
})().catch(error=>{console.error(error);process.exitCode=1;});
