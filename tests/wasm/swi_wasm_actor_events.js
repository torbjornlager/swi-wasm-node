// Actor events (docs/runtime.md#actor-events): what the page's actors do, in
// swi-prolog-node's node-event vocabulary, while a listener exists. Real
// engines and real worker threads, through the public session API.
'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const {Worker:Thread}=require('node:worker_threads');
const runtime=require('../../web/vendor/swi-wasm-node.js');
const ROOT=path.resolve(__dirname,'../..');
const payloads=process.env.WP_WASM_SOURCE_DIR;
assert.ok(payloads,'Run through tools/test.py, which supplies the packaged payloads');
global.window={clearTimeout,setTimeout,location:{origin:'http://runtime.invalid'}};
class BrowserWorker {
  constructor() {
    this.thread=new Thread(`
      const {parentPort,workerData}=require('node:worker_threads');
      const fs=require('node:fs'),path=require('node:path');
      global.self={crypto:require('node:crypto').webcrypto,postMessage:m=>parentPort.postMessage(m),close:()=>{}};
      global.window=global.self;
      global.importScripts=()=>{global.SWIPL=require(path.join(workerData.root,'web/swipl-bundle.js'));};
      global.fetch=async url=>{
        const base='http://runtime.invalid/release/prolog/';
        const text=fs.readFileSync(path.join(workerData.payloads,url.slice(base.length)),'utf8');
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
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(test,ms=10000) {
  for(const t0=Date.now();!test();) {
    if(Date.now()-t0>ms)return false;
    await wait(10);
  }
  return true;
}
const pingPong=`
ping(0, Pong_Pid) :- Pong_Pid ! finished.
ping(N, Pong_Pid) :- self(Self), Pong_Pid ! ping(Self), receive({pong -> true}), N1 is N - 1, ping(N1, Pong_Pid).
pong :- receive({finished -> true ; ping(Ping_Pid) -> Ping_Pid ! pong, pong}).
ping_pong :-
    spawn(pong, Pong_Pid, [src_predicates([pong/0])]),
    spawn(ping(3, Pong_Pid), _, [src_predicates([ping/2])]).
`;

(async()=>{
  const events=[];
  // Before anyone listens, nothing is built; the node runs as before.
  const node=runtime.create({workerUrl:'http://runtime.invalid/release/actor.js',engineUrl:'http://runtime.invalid/release/engine.js',
    prologBaseUrl:'http://runtime.invalid/release/prolog/',sharedDatabaseUrl:null});
  try {
    await node.open({source:pingPong});
    assert.equal((await node.query('spawn(true,_)')).type,'success');
    assert.throws(()=>runtime.listenActorEvents('no'),/function/);
    // A listener that fails does not stop the actors or the other listeners.
    const failing=runtime.listenActorEvents(()=>{throw new Error('listener bug');});
    const unlisten=runtime.listenActorEvents(e=>events.push(e));
    const shell=node.swiWasm2ShellPid+'@localhost';
    const of=(type,test=()=>true)=>events.filter(e=>e.type===type&&test(e));

    // ping_pong: the toplevel spawns pong and ping, which talk until ping says finished.
    assert.equal((await node.query('ping_pong')).type,'success');
    const spawnOf=functor=>of('spawned',e=>e.parent===shell&&e.goal.includes(functor))[0];
    assert.ok(await until(()=>spawnOf('pong')&&spawnOf('ping(')&&of('down',e=>e.pid===spawnOf('pong').pid||e.pid===spawnOf('ping(').pid).length===2),
      JSON.stringify(events));
    const pong=spawnOf('pong').pid,ping=spawnOf('ping(').pid;
    assert.match(pong,/^[1-9][0-9]{9}@localhost$/);
    assert.equal(spawnOf('pong').options.link,true);
    assert.ok(events.every(e=>typeof e.time==='number'));
    const talk=of('sent',e=>[ping,pong].includes(e.from)).map(e=>[e.from===ping?'ping':'pong',e.pid===ping?'ping':'pong',e.message.replace(/@\([0-9]{10},localhost\)|[0-9]{10}@localhost/,'P')]);
    assert.deepEqual(talk,[
      ['ping','pong','ping(P)'],['pong','ping','pong'],['ping','pong','ping(P)'],['pong','ping','pong'],
      ['ping','pong','ping(P)'],['pong','ping','pong'],['ping','pong','finished']],JSON.stringify(talk));
    assert.ok(of('sent',e=>e.from===ping).every(e=>e.to===pong),'To is the target as written');
    assert.deepEqual(of('down',e=>[ping,pong].includes(e.pid)).map(e=>e.reason),['true','true']);
    const at=e=>events.indexOf(e);
    assert.ok(at(of('spawned',e=>e.pid===pong)[0])<at(of('sent',e=>e.pid===pong)[0]),'spawned before the first message');
    console.log('ok   ping_pong: spawned, sent and down, in order');

    // A registered name: registered, a send to it resolves, unregistered, and a name lost on stop.
    events.length=0;
    assert.equal((await node.query('spawn(receive({stop->true}),P),register(echo,P),unregister(echo),register(echo2,P),echo2!stop')).type,'success');
    assert.ok(await until(()=>of('down').length===1));
    const echo=of('spawned')[0].pid;
    assert.deepEqual(events.filter(e=>e.type!=='spawned').map(e=>[e.type,e.name||e.to,e.pid===echo?'echo':e.pid]),
      [['registered','echo','echo'],['unregistered','echo','echo'],['registered','echo2','echo'],['sent','echo2','echo'],
       ['down',undefined,'echo'],['unregistered','echo2','echo']]);
    console.log('ok   registered and unregistered, and a send to a name');

    // An exit signal, and a monitor's down, which the node sends.
    events.length=0;
    assert.equal((await node.query('spawn(receive({never->true}),P),monitor(P,R),exit(P,kill),receive({down(P,R,kill)->true})')).type,'success');
    const victim=of('spawned')[0].pid;
    assert.deepEqual(of('exit_sent').map(e=>[e.from,e.to,e.reason]),[[shell,victim,'kill']]);
    assert.deepEqual(of('down').map(e=>[e.pid,e.reason]),[[victim,'kill']]);
    const notice=of('sent',e=>e.from==='system')[0];
    assert.equal(notice.pid,shell);
    assert.match(notice.message,new RegExp('^down\\('+victim+',.*,kill\\)$'));
    assert.ok(at(of('down')[0])<at(notice),'down before the watchers are told');
    console.log('ok   exit_sent, down, and a monitor\'s down sent by the node (system)');

    // A message to an actor that has stopped: sent, then undelivered.
    events.length=0;
    assert.equal((await node.query('spawn(true,P),monitor(P,R),receive({down(P,R,_)->true}),P!late')).type,'success');
    const gone=of('spawned')[0].pid;
    assert.deepEqual(of('sent',e=>e.message==='late').map(e=>[e.from,e.pid]),[[shell,gone]]);
    assert.deepEqual(of('undelivered').map(e=>[e.from,e.pid,e.message]),[[shell,gone,'late']]);
    console.log('ok   undelivered after a send to an actor that has stopped');

    // A stopping actor kills its linked child: an exit signal from the parent.
    events.length=0;
    assert.equal((await node.query('self(Me),spawn((spawn(receive({never->true}),C),Me!child(C),receive({stop->true})),P),receive({child(_)->true}),P!stop')).type,'success');
    assert.ok(await until(()=>of('down').length===2),JSON.stringify(events));
    const parent=of('spawned',e=>e.parent===shell)[0].pid,child=of('spawned',e=>e.parent===parent)[0].pid;
    assert.deepEqual(of('exit_sent').map(e=>[e.from,e.to,e.reason]),[[parent,child,'kill']]);
    assert.deepEqual(of('down').map(e=>[e.pid,e.reason]).sort(),[[parent,'true'],[child,'kill']].sort());
    console.log('ok   a stopping actor\'s exit signal to its linked child');

    // Once no one listens, nothing more is reported.
    unlisten();failing();unlisten();
    events.length=0;
    assert.equal((await node.query('spawn(true,P),monitor(P,R),receive({down(P,R,_)->true})')).type,'success');
    await wait(50);
    assert.deepEqual(events,[]);
    console.log('ok   no listener, no events');
  } finally {node.dispose();}
  console.log('Actor events: spawned, sent, undelivered, exit_sent, down, registered and unregistered passed');
})().catch(error=>{console.error(error);process.exitCode=1;});
