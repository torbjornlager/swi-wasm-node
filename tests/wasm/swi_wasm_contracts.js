// Semantic-contract tests for the SWI-WASM Worker runtime (web/
// swi_wasm_actor_worker.js), run against the real SWI-WASM engine
// (web/swipl-bundle.js) under Node.
//
// Each scenario runs in its own Node process. Worker scenarios boot a mock
// coordinator: requests are answered at once, and every message the Worker
// sends is recorded.  The scenarios pin the decisions recorded in
// "Semantic Contracts: Decisions Before Repair" (D1-D5) for the browser
// runtime, as the tiered Prolog tests pin them for the native node.
//
// Run:  node tests/wasm/swi_wasm_contracts.js            (all scenarios)
//       node tests/wasm/swi_wasm_contracts.js <scenario> (one, verbose)

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const WASM_DIR = process.env.WP_WASM_SOURCE_DIR || path.join(ROOT,"web/wasm");
const NATIVE_ROOT = process.env.TRINITY_PINNED_SWI_ROOT;
if (!WASM_DIR) throw new Error("Set WP_WASM_SOURCE_DIR to the packaged wasm directory");
const PID = "1234567890";
const QPID = PID + "@localhost";
const CLIENT = "9999999999";
const runtimeSource = fs.readFileSync(path.join(ROOT,"web/vendor/swi-wasm-node.js"),"utf8");
const runtime = require(path.join(ROOT,"web/vendor/swi-wasm-node.js"));
const testHost = process.env.SWI_WASM_TEST_HOST ? require(process.env.SWI_WASM_TEST_HOST) : null;
const behaviourBody = runtimeSource.split("swiWasmBehaviourProlog: function() {")[1].split("\n          },")[0];
const behaviourSource = Function(behaviourBody)();

// ------------------------------------------------------------------ harness

function bootWorker() {
  const posted = [];
  const sends = [];
  const control = { hold: [], held: [], reply: null };
  let S = null;
  global.self = {
    crypto: require("crypto").webcrypto,
    postMessage: function(m) {
      posted.push(m);
      if (m.type !== "request" && control.event) control.event(m);
      if (m.type === "server_monitor_cleanup" && control.cleanup) control.cleanup(m);
      if (m.type === "request") {
        if (m.action === "send") sends.push({ to: m.to, message: m.message });
        if (control.request) { control.request(m); return; }
        if (control.hold.includes(m.action)) { control.held.push(m); return; }
        setImmediate(function() {
          const reply = m.action === "name_reserve" ? {result:"reserved"} : m.action === "name_publish" ? {result:"published"} : control.reply ? control.reply(m) : { result: true };
          S.onmessage({ data: Object.assign({ command: "reply", id: m.id, ok: true }, reply) });
        });
      }
    },
    close: function() { posted.push({ type: "closed" }); }
  };
  global.window = global.self;
  global.importScripts = function() {
    global.SWIPL = require(path.join(ROOT, "web", "swipl-bundle.js"));
  };
  global.fetch = async function(url) {
    const file = path.join(WASM_DIR, path.basename(String(url)));
    const text = fs.readFileSync(file, "utf8");
    return { ok: true, text: async function() { return text; } };
  };
  (0, eval)(fs.readFileSync(path.join(ROOT, "web", "swi_wasm_actor_worker.js"), "utf8"));
  S = global.self;
  return { S: S, posted: posted, sends: sends, control: control };
}

const sleep = function(ms) { return new Promise(function(r) { setTimeout(r, ms); }); };

async function until(pred, ms) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > (ms || 5000)) return false;
    await sleep(10);
  }
  return true;
}

async function startToplevel(W, lifecycle, source = behaviourSource, role = "actor") {
  W.S.onmessage({ data: {
    command: "start", contextPromises:!!W.contextPromises, pid: PID, behaviourSource: source, role: role,
    goal: "swi_wasm_actor_bridge:ptcp(" + QPID + ", " + CLIENT + "@localhost, " + (lifecycle || "true") + ")"
  } });
  if (!await until(function() { return W.posted.some(function(m) { return m.type === "started"; }); }, 20000)) {
    throw new Error("worker did not start");
  }
  await sleep(100);
}

async function startActor(W, goal) {
  W.S.onmessage({ data: { command: "start", pid: PID, goal: goal } });
  if (!await until(function() { return W.posted.some(function(m) { return m.type === "started"; }); }, 20000)) {
    throw new Error("worker did not start");
  }
}

function deliver(W, text) { W.S.onmessage({ data: { command: "deliver", message: text } }); }
function abort(W) { W.S.onmessage({ data: { command: "abort" } }); }
function messages(W) { return W.sends.map(function(s) { return s.message; }); }
async function nSends(W, n, ms) { await until(function() { return W.sends.length >= n; }, ms || 5000); return messages(W); }
function done(W) { return W.posted.filter(function(m) { return m.type === "done"; }); }

// Deterministic coordinator stand-in for the existing worker cleanup handshake.
function installCleanupReplies(W) {
  const monitors = {};
  W.control.reply = m => {
    if (m.action === "make_ref") return {result:"8765432100"};
    if (m.action === "monitor") monitors[m.target] = m.ref;
    if (m.action === "exit") {
      const ref = monitors[m.pid];
      setImmediate(()=>deliver(W,"down("+m.pid+","+ref+",killed)"));
    }
    return {result:true};
  };
}


function workbenchMethod(name, next) {
  if (runtime.methods[name]) return runtime.methods[name];
  if (testHost && testHost.method) return testHost.method(name,next);
  return function() { throw new Error('Host presentation method requires integration host: '+name); };
}

// Use the real coordinator's monitor table/removal/barrier, with only transport mocked.
function serverMonitorCoordinator(deliverMessage) {
  return {
    swiWasmActorMonitors: [], swiWasmActorWorkers: {}, cleaned: [],
    swiWasmHostEvent() {}, emitSwiWasmOutput() {},
    resolveSwiWasmActorTarget: x => String(x),
    swiWasmActorPidLive: () => true,
    parseSwiWasmRemoteActorPid: () => null,
    parseSwiWasmRemoteToplevelPid: () => null,
    monitorSwiWasmActor: workbenchMethod("monitorSwiWasmActor", "demonitorSwiWasmActorConfirmed"),
    demonitorSwiWasmActorConfirmed: workbenchMethod("demonitorSwiWasmActorConfirmed", "demonitorSwiWasmActor"),
    demonitorSwiWasmActor: workbenchMethod("demonitorSwiWasmActor", "cleanupSwiWasmServerMonitor"),
    cleanupSwiWasmServerMonitor: workbenchMethod("cleanupSwiWasmServerMonitor", "notifySwiWasmActorMonitors"),
    sendSwiWasmActorMessage(watcher, text) { deliverMessage(text); return true; }
  };
}

function installServerMonitorCoordinator(W) {
  const host = serverMonitorCoordinator(text => deliver(W, text));
  host.swiWasmActorWorkers[PID]={};
  const handleWorkerMessage=workbenchMethod("handleSwiWasmWorkerActorMessage","handleSwiWasmActorRequest");
  let nextRef = 8765432100;
  W.control.reply = m => {
    if (m.action === "make_ref") return {result:String(nextRef++)};
    if (m.action === "monitor") {
      const result=host.monitorSwiWasmActor(PID,m.target,m.ref);
      return W.control.monitorError ? {ok:false,error:W.control.monitorError} : {result:result};
    }
    if (m.action === "send" && m.to === "server" && W.control.sendError) return {ok:false,error:W.control.sendError};
    if (m.action === "send" && m.to === "server" && W.control.serverReply) {
      const ref=/,(\d{10}),request\)$/.exec(m.message)[1];
      deliver(W,ref+"-ok");
    }
    return {result:true};
  };
  W.control.cleanup = m => {
    host.cleaned.push(m.ref);
    // Simulate notifications already posted on the coordinator/worker channel.
    deliver(W,"down(server,"+m.ref+",queued)");
    handleWorkerMessage.call(host,PID,{data:m});
  };
  return host;
}


// The parent and children all run the real WASM runtime. Only browser Worker
// plumbing is adapted to Node worker_threads; coordinator methods are unmodified.
function scopedWorkerCoordinator(W, owner = PID) {
  const {Worker: NodeWorker} = require("worker_threads");
  if (!global.window.location) global.window.location={origin:"https://example.org"};
  const threads=new Set();
  const host=serverMonitorCoordinator(text=>deliver(W,text));
  W.contextPromises=true;
  host.options={}; host.created=[]; host.killed=[]; host.calls=0;
  global.qualifySwiWasmLocalPid = text => /^\d+$/.test(String(text)) ? text+"@localhost" : String(text);
  global.sanitizeDownReasonTerm = text => String(text);
  global.Worker=class {
    constructor() {
      const script=`
        const fs=require('fs'),path=require('path'),{parentPort}=require('worker_threads');
        const root=${JSON.stringify(ROOT)};
        global.self={postMessage:m=>parentPort.postMessage(m),close:()=>process.exit(0),crypto:require('crypto').webcrypto};
        global.window=global.self;
        global.self.startupTestReject=()=>Promise.reject(new Error('startup_js_original'));
        global.importScripts=()=>{global.SWIPL=require(path.join(root,'web/swipl-bundle.js'));};
        global.fetch=async url=>({ok:true,text:async()=>fs.readFileSync(path.join(process.env.WP_WASM_SOURCE_DIR,path.basename(String(url))),'utf8')});
        (0,eval)(fs.readFileSync(path.join(root,'web/swi_wasm_actor_worker.js'),'utf8'));
        parentPort.on('message',data=>global.self.onmessage({data}));
      `;
      this.thread=new NodeWorker(script,{eval:true}); threads.add(this);
      this.thread.on('message',m=>{
        if (host.options.holdReady && m.type==="ready") { host.heldReady=m; return; }
        if(this.onmessage) this.onmessage({data:m});
      });
      this.thread.on('error',e=>{if(this.onerror)this.onerror(e);});
    }
    postMessage(m) { this.thread.postMessage(m); }
    terminate() { threads.delete(this); return this.thread.terminate(); }
  };
  const methods={
    openSwiWasmStartup:"trackSwiWasmStartup",trackSwiWasmStartup:"finishSwiWasmStartup",finishSwiWasmStartup:"reserveSwiWasmName",
    reserveSwiWasmName:"publishSwiWasmName",publishSwiWasmName:"commitSwiWasmName",commitSwiWasmName:"releaseSwiWasmName",releaseSwiWasmName:"releaseSwiWasmNamesForOwner",releaseSwiWasmNamesForOwner:"swiWasmWorkerScopeKey",
    swiWasmWorkerScopeKey:"openSwiWasmWorkerScope", openSwiWasmWorkerScope:"reserveSwiWasmScopedWorker",
    reserveSwiWasmScopedWorker:"spawnSwiWasmScopedWorker",spawnSwiWasmScopedWorker:"releaseSwiWasmScopedWorker",
    releaseSwiWasmScopedWorker:"closeSwiWasmWorkerScopes",closeSwiWasmWorkerScopes:"closeSwiWasmWorkerScope",closeSwiWasmWorkerScope:"spawnSwiWasmWorkerActor",
    spawnSwiWasmWorkerActor:"spawnSwiWasmWorkerActorReady",spawnSwiWasmWorkerActorReady:"swiWasmRemoteNodeUrl",swiWasmRemoteNodeUrl:"loadSwiWasmUriSource",
    spawnSwiWasmStatechartActor:"disposeSwiWasmPromiseRequest",whereisSwiWasmActorName:"swiWasmActorPidLive",
    getSwiWasmPromiseContext:"createSwiWasmContextPromise", createSwiWasmContextPromise:"releaseSwiWasmPromiseCollectors",
    releaseSwiWasmPromiseCollectors:"closeSwiWasmPromiseContext",closeSwiWasmPromiseContext:"closeSwiWasmClientContext",closeSwiWasmClientContext:"disposeSwiWasmPromiseRequest",
    makeBrowserPromiseRef:"cleanupSwiWasm2ShellEntry",disposeSwiWasmPromiseRequest:"requestSwiWasmWorkerRpc",
    handleSwiWasmWorkerActorMessage:"handleSwiWasmActorRequest",handleSwiWasmActorRequest:"requestSwiWasmActorInput",
    notifySwiWasmActorMonitors:"deliverSwiWasmActorDown",deliverSwiWasmActorDown:"clearSwiWasmActorNamesForPid",
    registerSwiWasmActorName:"unregisterSwiWasmActorName",unregisterSwiWasmActorName:"whereisSwiWasmActorName",
    clearSwiWasmActorNamesForPid:"terminateLinkedSwiWasmChildren",terminateLinkedSwiWasmChildren:"exitSwiWasmActor",
    exitSwiWasmActor:"abortSwiWasmActor",finalizeSwiWasmWorkerActor:"receiveSwiWasmActorMessage",
    swiWasmActorListText:"sendSwiWasmActorMessage",
    swiWasmActorPidLive:"takeSwiWasmRemoteMonitor",
    startSwiWasmLocalChart:"stopSwiWasmLocalChart",stopSwiWasmLocalChart:"syncSwiWasmStatechartStatus",
    syncSwiWasmStatechartStatus:"runSwiWasmQuery"
  };
  for(const [name,next] of Object.entries(methods))host[name]=workbenchMethod(name,next);
  host.swiWasmReservedWorkerActorPids={};host.swiWasmActorNames={};host.swiWasmActorServices={};
  host.swiWasmBehaviourProlog=()=>behaviourSource;
  host.resolveSwiWasmActorTarget=text=>String(text).replace(/^@\((\d+),\s*localhost\)$/, '$1').replace(/@localhost$/,'');
  let nextPid=7000000000,nextRef=8900000000;
  host.randomSwiIdentity=()=>String(nextRef++);
  host.reserveSwiWasmActorRef=()=>String(nextRef++);
  host.reserveSwiWasmWorkerActorPid=watcher=>{const pid=String(nextPid++);host.swiWasmReservedWorkerActorPids[pid]=true;if(watcher!==undefined)host.trackSwiWasmStartup(watcher,pid);return pid;};
  host.log=()=>{};host.logSwiWasmWorkerTraffic=()=>{};
  host.swiWasmActorWorkers[owner]={worker:{postMessage:data=>{
    if (host.options.holdReservation && data.id===host.reservingRequest) {host.heldReservation=data;return;}
    W.S.onmessage({data});
  }},ready:true,done:false};
  host.sendSwiWasmActorMessage=function(to,text) {
    to=this.resolveSwiWasmActorTarget(to);
    if(to===owner)deliver(W,text);
    else if(to!==CLIENT && this.swiWasmActorWorkers[to] && !this.swiWasmActorWorkers[to].done)this.swiWasmActorWorkers[to].worker.postMessage({command:"deliver",message:text});
    return true;
  };
  const spawn=host.spawnSwiWasmWorkerActorReady;
  host.spawnSwiWasmWorkerActorReady=function(...args) {
    const pending=spawn.apply(this,args);this.created.push(args[2]);this.calls++;
    if(this.options.extraAt===this.calls){
      this.extraPid=args[2];this.extraRef=String(8999999900+this.calls);
      this.monitorSwiWasmActor(owner,args[2],this.extraRef);
    }
    if(this.options.failAt===this.calls){pending.catch(()=>{});throw new Error("startup_original");}
    return pending;
  };
  const exit=host.exitSwiWasmActor;
  host.exitSwiWasmActor=function(pid,reason){this.killed.push(String(pid));return exit.call(this,pid,reason);};
  W.control.request=m=>{
    if(m.action==="worker_scope_reserve")host.reservingRequest=m.id;
    host.handleSwiWasmActorRequest(owner,m);
  };
  W.control.event=m=>host.handleSwiWasmWorkerActorMessage(owner,{data:m});
  W.S.workerTestError=e=>e.message;
  host.live=()=>Object.keys(host.swiWasmActorWorkers).filter(p=>p!==owner&&!host.swiWasmActorWorkers[p].done);
  host.scopeCount=()=>Object.keys(host.swiWasmWorkerScopes||{}).length;
  host.stop=async()=>{host.closeSwiWasmPromiseContext();await Promise.all([...threads].map(w=>w.terminate()));};
  return host;
}



function spawnOptionCases(main=false) {
  const cases=[
    ["_","instantiation_error"], ["[unknown(1)]","domain_error(spawn_option,unknown(1))"],
    ["[link(true)|_]","instantiation_error"], ["[link(true)|bad]","type_error(list,_)"],
    ["[_]","instantiation_error"], ["[link]","domain_error(spawn_option,link)"],
    ["[link(true,false)]","domain_error(spawn_option,link(true,false))"],
    ["[link(_)]","instantiation_error"], ["[link(maybe)]","domain_error(boolean,maybe)"],
    ["[link(true),link(0)]","type_error(atom,0)"], ["[monitor(_)]","instantiation_error"],
    ["[monitor(1)]","type_error(atom,1)"], ["[node(_)]","instantiation_error"],
    ["[node(42)]","type_error(atom_or_string,42)"], ["[name(_)]","instantiation_error"],
    ["[name(compound(x))]","type_error(atom,compound(x))"],
    ["[target(_)]","instantiation_error"], ["[io_target(_)]","instantiation_error"],
    ["[src_text(p(a))]","type_error(atom_or_string,p(a))"],
    ["[src_text([112,46])]","type_error(atom_or_string,[112,46])"],
    ["[src_list(bad)]","type_error(list,bad)"], ["[src_list([p|_])]","instantiation_error"],
    ["[src_predicates([p])]","type_error(predicate_indicator,p)"],
    ["[src_predicates([p/(-1)])]","type_error(nonneg,-1)"],
    ["[src_predicates([P/1])]","instantiation_error"],
    ["[strategy(one_for_one)]","domain_error(spawn_option,strategy(one_for_one))"],
    ["[initial_state([])]","domain_error(spawn_option,initial_state([]))"],
    ["[start(true)]","domain_error(spawn_option,start(true))"],
    ["[monitor_ref(42)]","domain_error(spawn_option,monitor_ref(42))"],
    ["[src_text('fact(ok).'),unknown(1)]","domain_error(spawn_option,unknown(1))"]
  ];
  cases.push(["[src_uri(_)]","instantiation_error"], ["[src_uri(42)]","type_error(atom_or_string,42)"],
    ["[src_uri('https://example.org/source.pl'),src_uri(42)]","type_error(atom_or_string,42)"],
    ["[src_uri('https://example.org/source.pl'),unknown(1)]","domain_error(spawn_option,unknown(1))"]);
  // Validate the whole list even when a remote dispatch is selected.
  return cases.concat(cases.slice(1).map(([opts,err])=>["[node('https://example.org')|"+opts+"]",err]));
}
function invalidSpawnGoal([options,error]) {
  return "(Opts="+options+",term_variables(Opts,Vars),catch((spawn(true,Pid,Opts),State=accepted),error(Formal,context(spawn/3,_)),State=rejected),State==rejected,nonvar(Formal),Formal="+error+",var(Pid),maplist(var,Vars))";
}
// Mock transport only: the public predicates, option extraction and serializers
// execute in a real WASM engine. Each successful startup supplies a fresh pid.
function spawnOptionWorkerReplies(W) {
  let next=7100000000,nextRef=8900000000;
  let monitors=[];
  const local=text=>String(text).replace(/^@\((\d+),\s*localhost\)$/, '$1').replace(/@localhost$/,'');
  W.control.cleanup=m=>{monitors=monitors.filter(x=>x.ref!==m.ref);deliver(W,"'$server_monitor_cleaned'("+m.ref+")");};
  W.control.reply=m=>{
    if(m.action==="reserve_pid")return {result:String(next++)};
    if(m.action==="spawn"){
      if(m.goal.includes("wasm_supervisor_init"))deliver(W,"'$supervisor_ready'("+m.pid+"@localhost)");
      return {result:m.pid};
    }
    if(m.action==="remote_spawn")return {result:"8800000000@'https://example.org'"};
    if(m.action==="make_ref")return {result:String(nextRef++)};
    if(m.action==="monitor")monitors.push({pid:m.target,ref:m.ref});
    if(m.action==="exit")for(const watch of monitors.filter(x=>local(x.pid)===local(m.pid)))deliver(W,"down("+watch.pid+","+watch.ref+","+m.reason+")");
    return {result:true};
  };
}
function spawnOptionMainHarness() {
  const calls=[];let next=7200000000,nextRef=8900000000;const mailbox=[],monitors=[];
  function record(action,args,result){calls.push({action,args});return result;}
  Object.assign(global.self,{
    swiWasmSetDocumentBase:base=>{global.self.swiStatechartDocumentBase=base;return true;},
    swiWasmNamedChartStarted:()=>true,
    swiWasmNamedChartStopped:()=>{global.self.swiStatechartDocumentBase="";return true;},
    swiWasmSyncChartStatus:()=>true,
    swiWasmNameToken:()=>"mock-name",
    swiWasmNameReserve:(...args)=>Promise.resolve(record("name_reserve",args,"reserved")),
    swiWasmNamePublish:(...args)=>Promise.resolve(record("name_publish",args,"published")),
    swiWasmNameCommit:()=>Promise.resolve(true),
    swiWasmNameRelease:()=>true,
    swiWasmStartupOpen:()=>"mock-startup",
    swiWasmStartupFinish:()=>true,
    swiWasmActorReservePid:()=>record("reserve",[],String(next++)),
    swiWasmActorSpawnWithPid:(...args)=>{
      if(args[1].includes("wasm_supervisor_init"))mailbox.push("'$supervisor_ready'("+args[0]+"@localhost)");
      return Promise.resolve(record("spawn",args,args[0]));
    },
    swiWasmActorRemoteSpawn:(...args)=>Promise.resolve(record("remote",args,"8800000000@'https://example.org'")),
    swiWasmActorMonitor:(...args)=>{monitors.push({pid:args[0],ref:args[1]});return Promise.resolve(record("monitor",args,true));},
    swiWasmActorExit:(...args)=>{for(const m of monitors.filter(x=>x.pid===args[0]))mailbox.push("down("+m.pid+","+m.ref+","+args[1]+")");return Promise.resolve(record("exit",args,true));},
    swiWasmServerMonitorCleanup:ref=>{mailbox.push("'$server_monitor_cleaned'("+ref+")");return true;},
    swiWasmActorRegister:(...args)=>record("register",args,true),
    swiWasmActorMakeRef:()=>String(nextRef++),
    swiWasmBehaviourSource:()=>behaviourSource,
    swiWasmLoadUriSource:(...args)=>Promise.resolve(record("source",args,"uri_fact(ok).")),
    swiWasmActorReceive:()=>Promise.resolve(mailbox.shift()||null)
  });
  return calls;
}
const validSpawnOptions="[name(first),name(second),link(false),link(true),monitor(true),monitor(false),target(route(T)),io_target(route(T)),src_text('first(a).'),src_text(\"second(b).\"),src_list([list_fact(ok)]),src_predicates([spawn_fact/1])]";
const wrapperSetup="assertz(user:spawn_callback(_,S,ok,S)),";



// Run the same child-specification contract against both real WASM engines.
const invalidChildSpecs = [
  ["_", "instantiation_error"],
  ["[child(a,[start(true)])|bad]", "type_error(list,_)"],
  ["[_]", "instantiation_error"],
  ["[child(a,[start(true)])|_]", "instantiation_error"],
  ["[child(a,[start(true)|_])]", "instantiation_error"],
  ["[child(a,[start(true),_])]", "instantiation_error"],
  ["[child(a,[start(true),restart(_)])]", "instantiation_error"],
  ["[child(a,[start(true),start(true,false)])]", "domain_error(spawn_option,start(true,false))"],
  ["[wrong(a)]", "type_error(supervisor_child_spec,_)"],
  ["[child(_,[start(true)])]", "instantiation_error"],
  ["[child(42,[start(true)])]", "type_error(atom,42)"],
  ["[child(a,_)]", "instantiation_error"],
  ["[child(a,[start(true)|bad])]", "type_error(list,_)"],
  ["[child(a,[])]", "existence_error(option,start(a))"],
  ["[child(a,[start(_)])]", "instantiation_error"],
  ["[child(a,[start(42)])]", "type_error(callable,42)"],
  ["[child(a,[start(_:true)])]", "instantiation_error"],
  ["[child(a,[start(true),start(42)])]", "type_error(callable,42)"],
  ["[child(a,[start(true),restart(sometimes)])]", "type_error(oneof(_),sometimes)"],
  ["[child(a,[start(true),type(other)])]", "type_error(oneof(_),other)"],
  ["[child(a,[start(true),shutdown(-1)])]", "domain_error(supervisor_child_shutdown,-1)"],
  ["[child(a,[start(true),significant(maybe)])]", "domain_error(boolean,maybe)"],
  ["[child(a,[start(true),unknown(1)])]", "domain_error(spawn_option,unknown(1))"],
  ["[child(a,[start(true),monitor(maybe)])]", "domain_error(boolean,maybe)"],
  ["[child(a,[start(true)]),child(a,[start(true)])]", "permission_error(duplicate,supervisor_child_id,a)"],
  ["[child(a,[start(server(_,[]))])]", "instantiation_error"],
  ["[child(a,[start(server(cb,[initial_state(_),unknown(1)]))])]", "domain_error(spawn_option,unknown(1))"],
  ["[child(a,[start(start_sub_supervisor([child(b,[])],[]))])]", "existence_error(option,start(b))"],
  ["[child(a,[start(start_sub_supervisor([],[period(0)]))])]", "domain_error(supervisor_period,0)"],
  ["[child(a,[start(true)]),child(b,[])]", "existence_error(option,start(b))"]
];
async function childSpecContract(run, check, sideEffects, main) {
  for(const [spec,error] of invalidChildSpecs) {
    const goal="Specs="+spec+",catch((supervisor_spawn(Specs,Pid),fail),error("+error+",context(supervisor_spawn/3,_)),Caught=true),Caught==true,var(Pid)";
    check(await run(goal),"rejects initial specs "+spec);
  }
  const dynamic="catch((supervisor_spawn_child(sup,child(a,[]),Reply),fail),error(existence_error(option,start(a)),context(supervisor_spawn_child/3,_)),Caught=true),Caught==true,var(Reply)";
  check(await run(dynamic),"invalid dynamic API request rejected before send");
  check(await run("Specs=[child(a,[start(true)])|Specs],catch((supervisor_spawn(Specs,_),fail),error(representation_error(cyclic_term),_),Caught=true),Caught==true"),"cyclic initial list rejected");
  check(await run("Specs=[child(a,[start(start_sub_supervisor(Specs,[]))])],catch((supervisor_spawn(Specs,_),fail),error(representation_error(cyclic_term),_),Caught=true),Caught==true"),"recursive child specification rejected");
  check(sideEffects()===0,"all invalid initial/dynamic specs rejected before any transport or startup");
  const b="swi_wasm_actor_bridge:";
  check(await run("S=sup(one_for_one,1,5,[],[]),"+b+"wasm_handle_supervisor_call(start_child(child(a,[])),error(error(existence_error(option,start(a)),_)),S,After),After==S,"+b+"wasm_handle_supervisor_call(count_children,[specs-0,active-0,supervisors-0,workers-0],After,After)"),"malformed receiver request leaves supervisor responsive and unchanged");
  check(await run("S=sup(one_for_one,1,5,[child(a,pid,child(a,[start(true)]))],[]),"+b+"wasm_handle_supervisor_call(start_child(child(a,[start(true)])),error(already_present),S,After),After==S"),"duplicate dynamic ID rejected without spawning");
  check(sideEffects()===0,"receiver validation and duplicates have no startup side effects");
  const valid="Specs=[child(a,[start(goal(X)),start(other(X)),restart(temporary),restart(permanent),shutdown(0.25),type(worker),significant(false),src_list([fact(X)])]),child(b,[start(server(cb,[initial_state(X),initial_state(other),name(first),name(second)]))]),child(c,[start(start_sub_supervisor([child(n,[start(goal(X))])],[strategy(rest_for_one),intensity(0),period(0.25)])),type(supervisor),shutdown(infinity)]),child(d,[start(true),shutdown(brutal_kill)])]";
  check(await run(valid+",copy_term(Specs,Before),"+b+"browser_validate_child_specs(Specs,supervisor_spawn/3),Specs =@= Before,var(X),Specs=[child(_,[start(goal(A)),start(other(B))|_]),child(_,[start(server(_,[initial_state(C)|_]))])|_],A==X,B==X,C==X"),"nested goals, metadata, duplicate settings and shared arbitrary state remain unchanged");
  check(await run("supervisor_spawn([child(a,[start(goal(X))])],_,[]),var(X)"),"valid initial startup preserves defaults and goal variables");
  check(await run(b+"browser_validate_child_specs([child(a,[start(true)]),child(b,[start(start_sub_supervisor([child(a,[start(true)])],[]))])],supervisor_spawn/3)"),"duplicate IDs in different supervisor lists are allowed");
  check(await run(b+"wasm_child_start(server(cb,[initial_state(X),initial_state(other),name(first)]),a,[name(child_name),src_list([fact(X)])],_),var(X)"),"server special form keeps arbitrary initial state and forwarded source sharing");
  check(await run(b+"wasm_child_start(start_sub_supervisor([],[strategy(rest_for_one),strategy(one_for_all),intensity(0),period(0.25)]),nested,[],_)"),"nested supervisor creation retains option precedence");
  check(await run("Original=child(plain,[start(goal(X)),start(other(X)),restart(temporary),shutdown(5),type(worker),significant(false),monitor(false)]),"+b+"wasm_handle_supervisor_call(start_child(Original),ok,sup(one_for_one,1,5,[],[]),sup(one_for_one,1,5,[child(plain,_,Saved)],[])),Saved==Original,var(X)"),"valid dynamic child retains original shared specification");
  const uriSpec="[child(a,[start(server(cb,[src_uri('https://example.org/support.pl')]))])]";
  check(await run(b+"browser_validate_child_specs("+uriSpec+",supervisor_spawn/3)"),"nested source options accept URI loading in both runtimes");
}


// Exercise the actual supervisor down handler and spawn path in each engine;
// only coordinator startup/monitoring is mocked. Do not pin deferred ordering
// or inactive-child bookkeeping behavior in these policy tests.

async function supervisorNotificationContract(run, check) {
  const b="swi_wasm_actor_bridge:";
  const goal="self(Self),Spec=child(guarded,[start(true),restart(temporary)]),"+
    "State=sup(one_for_one,0,5,[child(guarded,7000000000,Spec)],[]),"+
    b+"wasm_remember_child_monitor(7000000000,8000000000),"+
    b+"wasm_remember_child_monitor(retired,old),"+
    "send(Self,down(_,unknown,true)),send(Self,down(7000000000,_,true)),"+
    "send(Self,down(7000000000,wrong_reference,true)),"+
    "send(Self,down(undefined,unknown,true)),send(Self,down(unrelated,unknown,true)),"+
    "send(Self,'$sup'(Self,77,which_children)),"+
    "send(Self,down(7000000000,8000000000,true)),"+
    "send(Self,'$sup'(Self,78,which_children)),send(Self,'$sup'(Self,79,stop)),"+
    b+"wasm_supervisor_loop(State),"+
    "receive({77-Before->true}),Before==[info(guarded,7000000000,worker,temporary)],"+
    "receive({78-After->true}),After==[],receive({79-true->true}),"+
    "nb_current('$supervisor_child_monitors',[])";
  check(await run(goal),"loop ignores unspecified/wrong/retired identities, accepts its exact monitor, and prunes retired records");
  check(await run("State=sup(one_for_one,0,5,[child(retired,undefined,bad)],[]),"+
    b+"wasm_handle_down(Pid,false,State,Next),var(Pid),Next==State,"+
    b+"wasm_handle_down(undefined,false,State,Again),Again==State"),
    "direct bookkeeping cannot instantiate a pid or select a retired child");
}

async function supervisorRestartPolicyContract(run, spawnCount, check) {
  const reasons=["true","false","exception(test_error)","killed","shutdown"];
  for(const policy of ["transient","permanent","temporary"]) {
    for(const reason of reasons) {
      const restart=policy==="permanent"||(policy==="transient"&&reason!=="true");
      const before=spawnCount();
      const expected=restart?
        "State=sup(one_for_one,10,5,Children,[_]),memberchk(child(policy_child,NewPid,Saved),Children),nonvar(NewPid),Saved==Spec":
        "State=sup(one_for_one,10,5,_,[])";
      const goal="Spec=child(policy_child,[start(receive({stop->true})),restart("+policy+")]),"+
        "swi_wasm_actor_bridge:wasm_handle_down(7000000000,"+reason+",sup(one_for_one,10,5,[child(policy_child,7000000000,Spec)],[]),State),"+expected;
      check(await run(goal),policy+" / "+reason+" preserves the expected restart record");
      check(spawnCount()-before===(restart?1:0),policy+" / "+reason+(restart?" starts one replacement":" starts no replacement"));
    }
  }
}


async function behaviourWarningContract(run, check, incomingSource) {
  const b="swi_wasm_actor_bridge:";
  check(await run("assertz((user:message_hook(M,warning,_) :- assertz(user:observed_warning(M)))),assertz((user:message_hook(M,error,_) :- assertz(user:observed_error(M))))"),"install observer after production warning hooks");
  async function load(file,text,assertion,expected){
    const loadSource=b+"load_private_source("+JSON.stringify(file)+")";
    const attempt=expected ? "catch(("+loadSource+",fail),"+expected+",true)" : loadSource;
    const goal="setup_call_cleanup(open('"+file+"',write,S),format(S,'~s',["+text+"]),close(S)),"+attempt+","+assertion;
    check(await run(goal),file);
  }
  check(await run(b+"wasm_behaviour_source([node('https://example.org')],Remote),"+b+"wasm_behaviour_source(Raw),Remote==Raw"),"remote behavior source remains byte-for-byte unchanged");
  check(await run(b+"wasm_behaviour_source(Raw),(string_length(Raw,0)->"+b+"wasm_behaviour_source([],Local),Local==Raw;true)"),"empty internal source stays unchanged");
  const pre=JSON.stringify("parallel(_) :- true.\n");
  const post=JSON.stringify("\nfirst_solution(_,_) :- true.\n");
  const file="/warning_probe.pl";
  const loadGoal=(incomingSource?b+"browser_native_text("+JSON.stringify(incomingSource)+",B)":b+"wasm_behaviour_source([],B)")+","+b+"browser_native_text("+pre+",Pre),"+b+"browser_native_text("+post+",Post),atomics_to_string([Pre,B,Post],Text),"+
    "setup_call_cleanup(open('"+file+"',write,S),format(S,'~s',[Text]),close(S)),"+b+"load_private_source("+JSON.stringify(file)+"),"+
    "findall(PI,user:observed_warning(ignored_weak_import(user,swi_wasm_actor_bridge:PI)),PIs),sort(PIs,[first_solution/2,parallel/1]),"+
    "user:wasm_should_restart(transient,killed),findall(R,"+b+"behaviour_source_load(R),[]),findall(R,"+b+"behaviour_source_block(R),[])";
  check(await run(loadGoal),"only genuine user overrides before/after internal behavior remain visible; definitions still load");
  check(await run("retractall(user:observed_warning(_)),retractall(user:observed_error(_))"),"reset warning observer");
  // A marked block suppresses only weak-import warnings from the actor bridge.
  // Other diagnostics remain observable, and an omitted end marker is retired
  // when that load ends, so subsequent user loads cannot inherit suppression.
  const marked=JSON.stringify(":- swi_wasm_actor_bridge:behaviour_source_boundary(begin).\n:- print_message(warning,internal_warning_probe).\nbroken( .\n");
  await load("/warning_unterminated.pl",marked,
    "user:observed_warning(internal_warning_probe),user:observed_error(error(syntax_error(_),_)),"+
    "findall(R,"+b+"behaviour_source_load(R),[]),findall(R,"+b+"behaviour_source_block(R),[])", "error(syntax_error(_),file(_,3,_,_))");
  await load("/warning_user_override.pl",JSON.stringify("yield(_,_) :- true.\n"),
    "user:observed_warning(ignored_weak_import(user,swi_wasm_actor_bridge:yield/2))");
  await load("/warning_same_api_override.pl",JSON.stringify("server_spawn(_,_,_) :- true.\n"),
    "user:observed_warning(redefined_procedure(_,server_spawn/3))");
}


// A failing directive in private source is a creation error on every engine:
// error(directive_failed(Directive), _), never a warning followed by success.
async function directiveFailureContract(run, check) {
  const b="swi_wasm_actor_bridge:";
  const marker="web_prolog_exception:";
  const mk=t=>{globalThis.wasmDirectiveTestError=()=>new Error(t);if(global.self)global.self.wasmDirectiveTestError=globalThis.wasmDirectiveTestError;};
  if(!globalThis.swiWasmStartupErrorText)globalThis.swiWasmStartupErrorText=e=>String(e&&e.message||e);
  if(global.self&&!global.self.swiWasmStartupErrorText)global.self.swiWasmStartupErrorText=globalThis.swiWasmStartupErrorText;
  const write=(file,text)=>"setup_call_cleanup(open('"+file+"',write,S),format(S,'~s',["+JSON.stringify(text)+"]),close(S))";
  check(await run(write("/partial.pl","colour(red).\ncolour(blue.\n")+","+b+"load_private_source_status('/partial.pl',Status),string_concat('"+marker+"',Term,Status),term_string(E,Term),E=error(syntax_error(_),file(_,2,_,_))"),"partial source returns its line 2 compiler error");
  check(await run(write("/warning.pl","singleton_warning(X).\n")+","+b+"load_private_source_status('/warning.pl',Status),atom_string(ok,Status),\\+ "+b+"source_load_error(_)"),"singleton warnings do not block a later load");
  check(await run(write("/directive_fail.pl",":- fail.\ndirective_after_fail(yes).\n")+",catch(("+b+"load_private_source('/directive_fail.pl'),fail),error(directive_failed(D),_),D==fail)"),"':- fail.' raises directive_failed(fail)");
  check(await run(write("/directive_goal.pl","directive_goal_fact(a).\n:- directive_goal_fact(b).\n")+",catch(("+b+"load_private_source('/directive_goal.pl'),fail),error(directive_failed(D),_),D==directive_goal_fact(b))"),"a failing goal directive is reported unqualified");
  check(await run(write("/directive_two.pl",":- fail.\n:- 1 > 2.\n")+",catch(("+b+"load_private_source('/directive_two.pl'),fail),error(directive_failed(D),_),D==fail)"),"the first failing directive is reported");
  check(await run(write("/directive_ok.pl",":- dynamic directive_ok_dyn/1.\ndirective_ok_fact(1).\n:- true.\n")+","+b+"load_private_source('/directive_ok.pl'),directive_ok_fact(1)"),"succeeding directives and clauses load after an earlier failure");
  check(await run(b+"load_private_source_status('/directive_ok.pl',S),string(S),atom_string(A,S),A==ok"),"status helper reports ok");
  check(await run(b+"load_private_source_status('/directive_fail.pl',S),string_concat('"+marker+"',T,S),string(S),term_string(E,T),E=error(directive_failed(fail),_)"),"status helper carries the canonical exception term");
  check(await run("\\+ "+b+"recording_directive_failures,\\+ "+b+"source_directive_failure(_)"),"no recording state survives a load");
  mk(marker+"error(directive_failed(fail),_)");
  check(await run("E := wasmDirectiveTestError(),catch("+b+"rethrow_creation_error(E),error(directive_failed(D),_),D==fail)"),"a rejected spawn carrying the marker rethrows the term");
  mk("worker_error: unrelated");
  check(await run("E := wasmDirectiveTestError(),catch("+b+"rethrow_creation_error(E),X,X==E)"),"other JavaScript errors are rethrown unchanged");
  check(await run("catch("+b+"rethrow_creation_error(plain),X,X==plain)"),"Prolog exceptions are rethrown unchanged");
}

async function supervisorOrderContract(run, events, check) {
  const b="swi_wasm_actor_bridge:";
  const seed="A=child(a,[start(true)]),B=child(b,[start(goal(X)),src_list([fact(X)])]),C=child(c,[start(true)]),Children=[child(a,101,A),child(b,202,B),child(c,303,C)],";
  for(const strategy of ["one_for_one","one_for_all","rest_for_one"]) {
    const before=events();
    const pids=strategy==="one_for_one"?"PA==101,PC==303":strategy==="rest_for_one"?"PA==101,PC\\==303":"PA\\==101,PC\\==303";
    check(await run(seed+b+"wasm_handle_down(202,killed,sup("+strategy+",10,5,Children,[]),State),State=sup("+strategy+",10,5,[child(a,PA,SA),child(b,PB,SB),child(c,PC,SC)],[_]),SA==A,SB==B,SC==C,var(X),PB\\==202,"+pids+","+b+"wasm_handle_down(202,shutdown,State,Unchanged),Unchanged==State"),strategy+" preserves order, specs, sharing, unaffected pids and ignores stale down");
    const after=events();
    const names=strategy==="one_for_one"?["b"]:strategy==="rest_for_one"?["b","c"]:["a","b","c"];
    const exits=strategy==="one_for_one"?[]:strategy==="rest_for_one"?["303"]:["101","303"];
    check(JSON.stringify(after.spawn.slice(before.spawn.length))===JSON.stringify(names),strategy+" starts replacements in original order");
    check(JSON.stringify(after.exit.slice(before.exit.length))===JSON.stringify(exits),strategy+" stops only affected live siblings");
  }
  check(await run(seed+b+"wasm_handle_down(202,killed,sup(one_for_one,10,5,Children,[]),S1),S1=sup(_,_,_,[child(a,101,_),child(b,P1,_),child(c,303,_)],_),"+b+"wasm_handle_down(P1,killed,S1,S2),S2=sup(_,_,_,[child(a,101,_),child(b,P2,_),child(c,303,_)],_),P2\\==P1"),"repeated restarts retain position");
  let before=events();
  check(await run(seed+"S0=sup(one_for_one,10,5,Children,[]),"+b+"wasm_handle_supervisor_call(terminate_child(b),ok,S0,S1),S1=sup(_,_,_,[child(a,101,A),child(b,undefined,B),child(c,303,C)],[]),"+b+"wasm_handle_supervisor_call(count_children,[specs-3,active-2,supervisors-0,workers-2],S1,S1),"+b+"wasm_handle_supervisor_call(terminate_child(b),ok,S1,Same),Same==S1,"+b+"wasm_handle_down(202,shutdown,S1,Same),"+b+"wasm_handle_supervisor_call(delete_child(a),error(running),S1,Same),"+b+"wasm_handle_supervisor_call(restart_child(c),error(running),S1,Same),"+b+"wasm_handle_supervisor_call(start_child(B),error(already_present),S1,Same),"+b+"wasm_handle_supervisor_call(which_children,Info,S1,S1),Info==[info(a,101,worker,permanent),info(b,undefined,worker,permanent),info(c,303,worker,permanent)],var(X),"+b+"wasm_handle_supervisor_call(restart_child(b),ok(NewPid),S1,S2),S2=sup(_,_,_,[child(a,101,A),child(b,NewPid,SavedB),child(c,303,C)],[]),SavedB==B,var(X),NewPid\\==202,"+b+"wasm_handle_supervisor_call(count_children,[specs-3,active-3,supervisors-0,workers-3],S2,S2),"+b+"wasm_handle_down(202,shutdown,S2,Same2),Same2==S2,"+b+"wasm_handle_supervisor_call(terminate_child(b),ok,S2,S3),"+b+"wasm_handle_supervisor_call(delete_child(b),ok,S3,S4),S4=sup(_,_,_,[child(a,101,A),child(c,303,C)],[]),"+b+"wasm_handle_supervisor_call(count_children,[specs-2,active-2,supervisors-0,workers-2],S4,S4)"),"terminate/count/respawn/delete preserve records, reply formats and variable sharing");
  let after=events();
  check(after.spawn.length-before.spawn.length===1&&after.exit.length-before.exit.length===2,"idempotent termination and running/duplicate rejections have no extra side effects");
  for(const op of ["terminate_child","delete_child","restart_child"])check(await run("S=sup(one_for_one,1,5,[],[]),"+b+"wasm_handle_supervisor_call("+op+"(missing),error(not_found),S,T),T==S"),op+" preserves missing-child reply");
  before=events();
  check(await run("Spec=child(stopped,[start(goal(X)),restart(transient)]),"+b+"wasm_handle_down(202,true,sup(one_for_one,10,5,[child(stopped,202,Spec)],[]),S1),S1=sup(_,_,_,[child(stopped,undefined,Saved)],[]),Saved==Spec,var(X),"+b+"wasm_handle_supervisor_call(count_children,[specs-1,active-0,supervisors-0,workers-0],S1,S1),"+b+"wasm_handle_supervisor_call(restart_child(stopped),ok(Pid),S1,S2),S2=sup(_,_,_,[child(stopped,Pid,Again)],[]),Again==Spec,nonvar(Pid),var(X)"),"successful transient child retains its specification and can respawn");
  check(events().spawn.length-before.spawn.length===1,"transient success starts no replacement until explicit respawn");
  for(const reason of ["true","killed"])check(await run("Spec=child(temp,[start(true),restart(temporary)]),"+b+"wasm_handle_down(202,"+reason+",sup(one_for_one,10,5,[child(temp,202,Spec)],[]),S),S=sup(_,_,_,[],[]),"+b+"wasm_handle_supervisor_call(count_children,[specs-0,active-0,supervisors-0,workers-0],S,S)"),"temporary child removed after "+reason);
  before=events();
  check(await run(seed+"Stopped=[child(a,undefined,A),child(b,202,B),child(c,303,C)],"+b+"wasm_handle_down(202,killed,sup(rest_for_one,10,5,Stopped,[]),State),State=sup(_,_,_,[child(a,undefined,A),child(b,_,B),child(c,_,C)],[_]),"+b+"wasm_handle_supervisor_call(count_children,[specs-3,active-2,supervisors-0,workers-2],State,State),"+b+"wasm_stop_child_list([child(a,undefined,A)])"),"rest_for_one preserves an earlier inactive child and stopping skips undefined pids");
  after=events();check(JSON.stringify(after.exit.slice(before.exit.length))===JSON.stringify(["303"]),"inactive records never receive exit signals");
}

const wrapperKinds={toplevel:"toplevel_spawn/2",server:"server_spawn/4",supervisor:"supervisor_spawn/3",statechart:"statechart_spawn/2"};
function wrapperCall(kind, opts="Opts") {
  return {toplevel:"toplevel_spawn(Pid,"+opts+")", server:"server_spawn(spawn_callback,State,Pid,"+opts+")",
    supervisor:"supervisor_spawn([],Pid,"+opts+")",statechart:"statechart_spawn(Pid,"+opts+")"}[kind];
}
function wrapperOptionCases(kind, main=false) {
  let cases=spawnOptionCases(main).filter(([opts])=>!(kind==="server"&&opts.includes("initial_state("))&&
    !(kind==="supervisor"&&opts.includes("strategy("))&&!(kind==="statechart"&&opts.includes("src_uri(")));
  const specific={
    toplevel:[["[session(_)]","instantiation_error"],["[session(maybe)]","domain_error(boolean,maybe)"],
      ["[session(true),session(1)]","type_error(atom,1)"],
      ["[time_limit(_)]","instantiation_error"],["[time_limit(0)]","domain_error(time_limit,0)"],
      ["[time_limit(1),time_limit(-1)]","domain_error(time_limit,-1)"],
      ["[idle_limit(_)]","instantiation_error"],["[idle_limit(0)]","domain_error(idle_limit,0)"],
      ["[idle_limit(fast)]","type_error(number,fast)"],["[trace(true)]","domain_error(spawn_option,trace(true))"]],
    server:[["[session(true)]","domain_error(spawn_option,session(true))"],
      ["[initial_state(a,b)]","domain_error(spawn_option,initial_state(a,b))"]],
    supervisor:[["[strategy(_)]","instantiation_error"],["[strategy(random)]","domain_error(supervisor_strategy,random)"],
      ["[strategy(one_for_one),strategy(random)]","domain_error(supervisor_strategy,random)"],
      ["[intensity(_)]","instantiation_error"],["[intensity(-1)]","type_error(nonneg,-1)"],
      ["[intensity(1.5)]","type_error(nonneg,1.5)"],["[period(_)]","instantiation_error"],
      ["[period(0)]","domain_error(supervisor_period,0)"],["[period(fast)]","type_error(number,fast)"],
      ["[period(0.5),period(-1)]","domain_error(supervisor_period,-1)"]],
    statechart:[["[trace(_)]","instantiation_error"],["[trace(maybe)]","domain_error(boolean,maybe)"],
      ["[trace(true),trace(1)]","type_error(atom,1)"],["[src_uri(_)]","instantiation_error"],
      ["[src_uri(42)]","type_error(atom_or_string,42)"],
      ["[src_uri('https://example.org/chart.xml'),unknown(1)]","domain_error(spawn_option,unknown(1))"],
      ["[src_text('<invalid/>'),trace(maybe)]","domain_error(boolean,maybe)"],
      ["[src_text('<invalid/>'),src_text(42)]","type_error(atom_or_string,42)"]]
  }[kind];
  return cases.concat(specific,specific.map(([opts,err])=>["[node('https://example.org')|"+opts+"]",err]));
}
function invalidWrapperGoal(kind,[options,error]) {
  return "(Opts="+options+",term_variables(Opts,Vars),catch(("+wrapperCall(kind)+",Status=accepted),error(Formal,context("+wrapperKinds[kind]+",_)),Status=rejected),Status==rejected,nonvar(Formal),Formal="+error+",var(Pid),var(State),maplist(var,Vars))";
}
const simpleChart='<statechart version="0.2" initial="s"><state id="s"/></statechart>';
function wrapperWorkerReplies(W) {
  spawnOptionWorkerReplies(W);const previous=W.control.reply;
  W.control.reply=m=>{
    if(m.action==="remote_toplevel_spawn")return {result:"8800000000@'https://example.org'"};
    if(m.action==="statechart_document")return {result:"document("+JSON.stringify(simpleChart)+','+JSON.stringify(String(m.uri).replace(/^'|'$/g,''))+')'};
    if(m.action==="statechart_spawn")return {result:"7300000000"};
    return previous(m);
  };
}
async function loadCompatibilityStatecharts(engine) {
  engine.FS.mkdir("/wasm");
  for(const name of ["sxml_schema.pl","statechart_wasm_runtime.pl","statechart_wasm_model.pl","statechart_wasm_exec.pl","statechart_wasm.pl"])
    engine.FS.writeFile("/wasm/"+name,fs.readFileSync(path.join(WASM_DIR,name),"utf8"));
  return !!engine.prolog.query("use_module('/wasm/statechart_wasm.pl')").once();
}

function clientOptionCases() {
  const cases=[];
  for(const kind of ["rpc","promise","yield"]){
    const common=[
      ["_","instantiation_error"], ["[unknown(1)]","domain_error("+kind+"_option,unknown(1))"],
      ["[timeout(0)|_]","instantiation_error"], ["[timeout(0)|bad]","type_error(list,_)"],
      ["[_]","instantiation_error"], ["[timeout]","domain_error("+kind+"_option,timeout)"],
      ["[timeout(1,2)]","domain_error("+kind+"_option,timeout(1,2))"],
      ["[timeout(_)]","instantiation_error"], ["[timeout(fast)]","type_error(number,fast)"]
    ];
    for(const [options,error] of common)cases.push({kind,options,error});
    if(kind!=="yield")for(const [options,error] of [
      ["[limit(0)]","type_error(positive_integer,0)"], ["[limit(1.5)]","type_error(positive_integer,1.5)"],
      ["[limit(2),limit(0)]","type_error(positive_integer,0)"], ["[limit(_)]","instantiation_error"],
      ["[once(maybe)]","domain_error(boolean,maybe)"], ["[once(_)]","instantiation_error"],
      ["[http_timeout(fast)]","type_error(number,fast)"], ["[http_timeout(_)]","instantiation_error"],
      ["[src_text(p(a))]","type_error(atom_or_string,p(a))"],
      ["[src_text([112,46])]","type_error(atom_or_string,[112,46])"],
      ["[src_uri(42)]","type_error(atom_or_string,42)"], ["[src_uri(_)]","instantiation_error"],
      ["[src_list(bad)]","type_error(list,bad)"], ["[src_list([p|_])]","instantiation_error"],
      ["[src_predicates([p])]","type_error(predicate_indicator,p)"],
      ["[src_predicates([p/(-1)])]","type_error(nonneg,-1)"],
      ["[src_predicates([P/1])]","instantiation_error"],
      ["[authorization(digest(user,password))]","domain_error(http_authorization,digest(user,password))"],
      ["[request_header(bad)]","type_error(http_request_header,bad)"],
      ["[user_agent(42)]","type_error(atom_or_string,42)"],
      ["[src_uri('https://example.org/source.pl'),unknown(1)]","domain_error("+kind+"_option,unknown(1))"]
    ])cases.push({kind,options,error});
  }
  cases.push(
    {kind:"rpc",options:"[template(_)]",error:"domain_error(rpc_option,template(_))"},
    {kind:"rpc",options:"[offset(1)]",error:"domain_error(rpc_option,offset(1))"},
    {kind:"promise",options:"[offset(-1)]",error:"type_error(nonneg,-1)"},
    {kind:"promise",options:"[offset(1.5)]",error:"type_error(nonneg,1.5)"},
    {kind:"promise",options:"[offset(_)]",error:"instantiation_error"},
    {kind:"yield",options:"[on_timeout(42)]",error:"type_error(callable,42)"},
    {kind:"yield",options:"[on_timeout(_)]",error:"instantiation_error"},
    {kind:"yield",options:"[once(true)]",error:"domain_error(yield_option,once(true))"},
    {kind:"yield",options:"[timeout(none)]",error:"type_error(number,none)"}
  );
  return cases;
}
function invalidClientGoal(c) {
  const pi=c.kind==="promise" ? "promise/4" : c.kind+"/3";
  const call=c.kind==="yield" ? "yield(42,_,Opts)" : c.kind+"('https://example.org',p"+(c.kind==="promise"?",_":"")+",Opts)";
  return "(Opts="+c.options+",term_variables(Opts,Vars),catch(("+call+",State=accepted),error(Formal,context("+pi+",_)),State=rejected),State==rejected,nonvar(Formal),Formal="+c.error+",maplist(var,Vars))";
}
function compatibilityClientHarness() {
  const calls={rpc:[],source:[],promise:[],wait:0};
  const host={next:1234500000,makeBrowserPromiseRef:()=>String(host.next++)};
  global.self.encodeURIComponent=encodeURIComponent;
  global.self.swiResolveRpcBase=()=>"https://example.org";
  global.self.swiResolveRpcLoadUri=uri=>String(uri);
  global.self.swiEnsureFinalFullStop=text=>String(text).replace(/\.?$/,'.');
  global.self.swiRpcGet=url=>{calls.source.push(url);return "uri_fact(ok).";};
  global.self.swiRpcGetAsync=url=>{calls.rpc.push(url);return Promise.resolve("success([v(ok)],false)");};
  global.self._swiPromiseStore={items:{}};
  const text=runtimeSource.slice(runtimeSource.indexOf("            window._swiPromiseStore = "),runtimeSource.indexOf('            return this.loadSwiWasmEngineBundle().then(function() {',runtimeSource.indexOf("            window.swiPromiseStart = function")));
  const fetchMock=(url,options)=>{
    calls.promise.push({url,options});
    if(calls.hold)return new Promise(resolve=>{calls.complete=()=>resolve({text:()=>Promise.resolve("% swi_text_1\nsuccess([done],false)")});});
    return Promise.resolve({text:()=>Promise.resolve("% swi_text_1\nsuccess([-(ok,ok)],false)")});
  };
  Function("typedRpcAnswer","self","window","fetch",text)(runtime.helpers.typedRpcAnswer,host,global.self,fetchMock);
  const wait=global.self.swiPromiseWait;
  global.self.swiPromiseWait=(...args)=>{calls.wait++;return wait(...args);};
  return calls;
}

// Separate VM globals model separate browser engines. Run the actual bridge
// code and force one identical numeric reference per engine: identity is local,
// so isolation must not depend on random reference values being distinct.
function isolatedPromiseEngine(mode) {
  const vm=require("vm"), requests=[];
  const context=vm.createContext({setTimeout,clearTimeout,AbortController,console});
  context.self=context;context.window=context;
  if(mode==="main")context.document={}; // Page loads only the shared factory.
  context.crypto={getRandomValues:bytes=>{bytes.fill(0);return bytes;}};
  context.postMessage=m=>{if(m.type==="request")requests.push(m);};
  const workerSource=fs.readFileSync(path.join(ROOT,"web/swi_wasm_actor_worker.js"),"utf8");
  vm.runInContext(workerSource,context);
  let start,complete,cancelled;
  if(mode==="worker") {
    start=()=>context.actorPromiseStart("https://example.org","true","true",0,1,"",0,false,100);
    complete=value=>context.onmessage({data:{command:"reply",id:requests[0].id,ok:true,result:value}});
    cancelled=()=>context.disposals>0;
    context.disposals=0;
    context.postMessage=m=>{if(m.type==="request")requests.push(m);if(m.type==="promise_dispose")context.disposals++;};
  } else {
    context.makeBrowserPromiseRef=()=>"1000000000";
    context.fetch=(url,options)=>new Promise(resolve=>requests.push({resolve,signal:options.signal}));
    const text=runtimeSource.slice(runtimeSource.indexOf("            window._swiPromiseStore = "),runtimeSource.indexOf('            return this.loadSwiWasmEngineBundle().then(function() {',runtimeSource.indexOf("            window.swiPromiseStart = function")));
    context.typedRpcAnswer=runtime.helpers.typedRpcAnswer;
    vm.runInContext(text,context);
    start=()=>context.swiPromiseStart("https://example.org",100);
    complete=value=>requests[0].resolve({text:()=>Promise.resolve("% swi_text_1\n"+value)});
    cancelled=()=>requests[0].signal.aborted;
  }
  const prefix=mode==="worker"?"actorPromise":"swiPromise";
  return {start,complete,cancelled,
    claim:ref=>context[prefix+"Claim"](ref),wait:(...args)=>context[prefix+"Wait"](...args),
    commit:(...args)=>context[prefix+"Commit"](...args),cleanup:ref=>context[prefix+"Cleanup"](ref)};
}

async function promiseEngineIsolationContract(mode,check,otherMode="worker") {
  const a=isolatedPromiseEngine(mode),b=isolatedPromiseEngine(otherMode);
  const ref=a.start();
  try {
    check(b.claim(ref)==="missing_promise","another engine cannot claim an absent local reference");
    b.cleanup(ref);
    const ac=a.claim(ref);
    check(ac!=="missing_promise","foreign cleanup leaves the originating engine's promise intact");
    const other=b.start();
    check(ref===other,"test forces identical reference numbers in separate engines");
    const bc=b.claim(other),aw=a.wait(ref,ac,-1);
    a.complete("success([origin],false)");
    check(await aw==="success([origin],false)"&&a.commit(ref,ac)==="committed","originating engine collects its own answer");
    a.cleanup(ref);
    check(b.claim(other)==="busy_promise"&&!b.cancelled(),"collection and later cleanup do not alter the other engine's collector or transport");
    const bw=b.wait(other,bc,-1);b.complete("success([other],false)");
    check(await bw==="success([other],false)"&&b.commit(other,bc)==="committed","same-number reference collects only the receiving engine's own answer");
  } finally {a.cleanup(ref);b.cleanup(ref);}
  const c=isolatedPromiseEngine(mode),d=isolatedPromiseEngine(otherMode);
  const cr=c.start(),dr=d.start();
  try {
    c.cleanup(cr);
    check(c.cancelled()&&!d.cancelled(),"disposing a pending local promise cancels only its own transport");
    const dc=d.claim(dr),dw=d.wait(dr,dc,-1);d.complete("success([survived],false)");
    check(await dw==="success([survived],false)"&&d.commit(dr,dc)==="committed","other engine remains collectable after same-number disposal");
  } finally {c.cleanup(cr);d.cleanup(dr);}
}

// Inject Prolog failures at controlled startup boundaries while retaining the
// real spawn, monitor, supervisor loop and coordinator implementation.
const startupFaultSource=(":- dynamic user:restart_seen/1, user:restart_armed/0.\n"+behaviourSource)
  .replace("wasm_child_start(Goal, Id, ChildOptions, Pid) :-",`
wasm_child_start(restart_probe(Mode), Id, Options, Pid) :- !,
    ( user:restart_seen(Id) ->
      ( Mode == fail -> fail ; Mode == throw -> throw(restart_original) ; true )
    ; assertz(user:restart_seen(Id)) ),
    spawn(receive({never->true}),Pid,[name(Id)|Options]),
    ( Mode == after, user:restart_armed -> throw(restart_after_error) ; true ).
wasm_child_start(startup_fault, _, _, _) :- !, throw(startup_original).
wasm_child_start(startup_fail, _, _, _) :- !, fail.
wasm_child_start(startup_js_fault, _, _, _) :- !, P := startupTestReject(), actor_await(P,_).
wasm_child_start(startup_after_spawn, Id, Options, Pid) :- !,
    spawn(receive({never->true}),Pid,[name(Id)|Options]), throw(startup_after_spawn_error).
wasm_child_start(startup_monitor_fault, Id, Options, Pid) :- !,
    spawn(receive({never->true}),Pid,[name(Id)|Options]).
wasm_child_start(Goal, Id, ChildOptions, Pid) :-`)
  .replace("wasm_supervisor_loop(State0) :- wasm_prune_child_monitors(State0), receive({", "wasm_supervisor_loop(State0) :- wasm_prune_child_monitors(State0), receive({arm_restart -> assertz(user:restart_armed), wasm_supervisor_loop(State0) ; disarm_restart -> retractall(user:restart_armed), retractall(user:restart_seen(_)), wasm_supervisor_loop(State0) ;")
  .replace("( monitor(Pid, Ref) -> wasm_remember_child_monitor(Pid, Ref) ;", "( monitor(Pid, Ref) -> wasm_remember_child_monitor(Pid, Ref), (Start == startup_monitor_fault -> throw(startup_monitor_error) ; Start == restart_probe(monitor), user:restart_armed -> throw(restart_monitor_error) ; true) ;");
if (!startupFaultSource.includes("throw(startup_monitor_error)") ||
    !startupFaultSource.includes("arm_restart -> assertz")) {
  throw new Error("supervisor startup fault-injection boundaries were not found");
}

async function supervisorStartupContract(run,host,check) {
  const idle="receive({never->true})";
  check(await run("catch((supervisor_spawn([child(good,[start("+idle+"),link(false)]),child(bad,[start(startup_fault),link(false)])],_,[link(false)]),fail),error(supervisor_start_failed(_,startup_original),_),true)"),"initial failure preserves original Prolog error");
  check(await until(()=>host.live().length===0),"initial rollback stops earlier detached children and supervisor");
  check(Object.keys(host.swiWasmStartups||{}).length===0&&host.swiWasmActorMonitors.length===0,"initial rollback retires journals and monitors");
  check(await run("catch((supervisor_spawn([child(nested,[start(start_sub_supervisor([child(grandchild,[start("+idle+"),link(false)])],[])),link(false)]),child(bad,[start(startup_after_spawn),link(false)])],_,[link(false)]),fail),error(supervisor_start_failed(_,startup_after_spawn_error),_),true)"),"nested startup preserves error after a child was created");
  check(await until(()=>host.live().length===0),"outer rollback includes committed nested starts and detached grandchildren");
  check(await run("catch((supervisor_spawn([child(prior,[start("+idle+"),link(false)]),child(bad,[start(startup_js_fault),link(false)])],_,[link(false)]),fail),error(supervisor_start_failed(_,error(supervisor_startup_error(_),supervisor_spawn/3)),_),true)"),"initial JavaScript exception is reported as a portable startup error");
  check(await until(()=>host.live().length===0),"JavaScript startup failure also rolls back prior actors");
  check(await run("supervisor_spawn([child(stable,[start("+idle+"),link(false)])],Sup,[link(false)]),assertz(user:startup_sup(Sup))"),"successful initial startup commits without stopping children");
  const before=host.live().slice().sort();
  host.monitorSwiWasmActor(host.swiWasmActorWorkers.main?"main":PID,before.at(-1),"8989898989");
  const monitors=host.swiWasmActorMonitors.length;
  for(const [goal,error] of [["startup_fail","error(child_spawn_failed(attempt,startup_fail),wasm_start_child/3)"],["startup_fault","startup_original"],["startup_after_spawn","startup_after_spawn_error"],["startup_monitor_fault","startup_monitor_error"],["startup_js_fault","error(supervisor_startup_error(_),supervisor_spawn/3)"]]) {
    check(await run("user:startup_sup(Sup),supervisor_spawn_child(Sup,child(attempt,[start("+goal+"),link(false)]),Reply),Reply=error("+error+"),supervisor_count_children(Sup,[specs-1,active-1,supervisors-0,workers-1])"),"dynamic "+goal+" returns original error and preserves supervisor state");
    check(await until(()=>JSON.stringify(host.live().slice().sort())===JSON.stringify(before)),"dynamic "+goal+" reclaims only its attempted child");
    check(host.swiWasmActorMonitors.length===monitors&&Object.keys(host.swiWasmStartups||{}).length===0,"dynamic "+goal+" leaves no new monitor or journal");
  }
  const exit=host.exitSwiWasmActor;
  host.exitSwiWasmActor=function(...args){exit.apply(this,args);throw new Error("cleanup_secondary");};
  try {
    check(await run("user:startup_sup(Sup),supervisor_spawn_child(Sup,child(attempt,[start(startup_after_spawn),link(false)]),error(startup_after_spawn_error)),supervisor_count_children(Sup,[specs-1,active-1,supervisors-0,workers-1])"),"secondary cleanup error does not replace startup error");
  } finally {host.exitSwiWasmActor=exit;}
  check(host.swiWasmActorMonitors.some(m=>m.ref==="8989898989"),"unrelated explicit monitor survives failed additions");
  check(await run("user:startup_sup(Sup),supervisor_spawn_child(Sup,child(attempt,[start(server(startup_callback,[name(stable),src_text('startup_callback(_,S,ok,S).')])),link(false)]),error(error(permission_error(register,actor_name,stable),_))),supervisor_count_children(Sup,[specs-1,active-1,supervisors-0,workers-1])"),"server wrapper collision returns the name error before creation");
  check(await until(()=>JSON.stringify(host.live().slice().sort())===JSON.stringify(before)),"server name collision leaves no new actor");
  check(await run("user:startup_sup(Sup),supervisor_spawn_child(Sup,child(attempt,[start("+idle+"),link(false)]),ok),supervisor_count_children(Sup,[specs-2,active-2,supervisors-0,workers-2]),supervisor_which_children(Sup,[info(stable,A,_,_),info(attempt,B,_,_)]),supervisor_halt(Sup),exit(A,kill),exit(B,kill)"),"failed id is reusable and successful dynamic addition retains ordering and ok reply");
  check(await until(()=>host.live().length===0),"test actors stopped");
}

async function supervisorRestartContract(run,host,check) {
  check(await run("spawn(receive({stop->true}),U,[link(false)]),monitor(U,UR),assertz(user:restart_unrelated(U,UR))"),"unrelated actor and monitor created");
  const baseline=host.live().slice().sort();
  for(const strategy of ["one_for_one","one_for_all","rest_for_one"]) {
    for(const [mode,reason] of [["fail","error(child_spawn_failed(c,restart_probe(fail)),wasm_start_child/3)"],["throw","restart_original"],["after","restart_after_error"],["monitor","restart_monitor_error"]]) {
      const crash=strategy==="one_for_one"?"C":"B";
      check(await run("supervisor_spawn([child(a,[start(receive({never->true})),link(false)]),child(b,[start(receive({never->true})),link(false)]),child(c,[start(restart_probe("+mode+")),link(false)])],Sup,[strategy("+strategy+"),link(false)]),supervisor_which_children(Sup,[info(a,_,_,_),info(b,B,_,_),info(c,C,_,_)]),monitor(Sup,SR),send(Sup,arm_restart),exit("+crash+",kill),receive({down(Sup,SR,restart_failed(c,"+reason+"))->true}),receive({'$supervisor_failed'(Sup,_)->Stale=true},[timeout(0),on_timeout(Stale=false)]),Stale==false"),strategy+" "+mode+" reports failed replacement without stale startup report");
      check(await until(()=>JSON.stringify(host.live().slice().sort())===JSON.stringify(baseline)),strategy+" "+mode+" rolls back replacements and stops detached siblings");
      check(Object.keys(host.swiWasmStartups||{}).length===0&&host.swiWasmActorMonitors.length===1,"only unrelated monitor remains after restart failure");
    }
  }
  for(const [mode,reason] of [["fail","error(child_spawn_failed(c,restart_probe(fail)),wasm_start_child/3)"],["throw","restart_original"],["after","restart_after_error"],["monitor","restart_monitor_error"]]) {
    check(await run("supervisor_spawn([child(c,[start(restart_probe("+mode+")),link(false)])],Sup,[link(false)]),supervisor_terminate_child(Sup,c,ok),send(Sup,arm_restart),supervisor_respawn_child(Sup,c,error("+reason+")),supervisor_count_children(Sup,[specs-1,active-0,supervisors-0,workers-0]),send(Sup,disarm_restart),supervisor_respawn_child(Sup,c,ok(_)),supervisor_count_children(Sup,[specs-1,active-1,supervisors-0,workers-1]),monitor(Sup,SR),supervisor_halt(Sup),receive({down(Sup,SR,_)->true})"),"explicit "+mode+" failure preserves inactive record, reply and retry");
    check(await until(()=>JSON.stringify(host.live().slice().sort())===JSON.stringify(baseline)),"explicit failed attempt and successful retry leave no actors");
  }
  check(await run("user:restart_unrelated(U,UR),U!stop,receive({down(U,UR,true)->true})"),"unrelated actor and explicit monitor survive all failures");
}

function remoteNamingPeer(host) {
  const originalWS=global.WebSocket;
  const methods={swiWasmRemoteSpawnOperation:"takeSwiWasmSpawnReply",takeSwiWasmSpawnReply:"invalidateSwiWasmRemoteNames",invalidateSwiWasmRemoteNames:"spawnSwiWasmRemoteActor",spawnSwiWasmRemoteActor:"spawnSwiWasmRemoteToplevel",spawnSwiWasmRemoteToplevel:"callSwiWasmRemoteToplevel",ensureSwiWasmRemoteActorConnection:"acceptSwiWasmRemoteIo",swiWasmRemoteNodeUrl:"loadSwiWasmUriSource",swiWasmRemoteWsUrl:"parseSwiWasmRemoteActorPid",parseSwiWasmRemoteActorPid:"parseSwiWasmRemoteToplevelPid",parseSwiWasmRemoteToplevelPid:"ensureSwiWasmRemoteActorConnection",takeSwiWasmRemoteMonitor:"monitorSwiWasmActor",noteSwiWasmRemoteActorEnd:"takeSwiWasmRemoteMonitor"};
  for(const [name,next] of Object.entries(methods))host[name]=workbenchMethod(name,next);
  const oldResolve=host.resolveSwiWasmActorTarget;
  host.resolveSwiWasmActorTarget=text=>oldResolve(String(text).replace(/^@\((\d+),\s*'([^']+)'\)$/,"$1@'$2'"));
  host.swiWasmRemoteActorConnections={};host.swiWasmRemoteActorKinds={};host.toplevelSpawnOptionsText=()=>"[]";
  host.acceptSwiWasmRemoteIo=()=>{};host.deliverSwiWasmRemoteResult=()=>{};
  const state={mode:"normal",commands:[],live:new Set(),held:[],sockets:[],next:4000};
  global.window.setTimeout=setTimeout;global.window.clearTimeout=clearTimeout;
  class Socket {
    static OPEN=1;
    constructor(_url,protocols){this.protocol=state.sync&&protocols ? "web-prolog-sync-v1" : "";this.readyState=1;state.sockets.push(this);setImmediate(()=>{if(this.onopen)this.onopen();});}
    emit(m){this.onmessage({data:JSON.stringify(m)});}
    send(text){const m=JSON.parse(text);state.commands.push(m);
      if(m.command==="transport_hello")return setImmediate(()=>this.emit({type:"transport_welcome",term_codec:"swi_text_1",protocol:"web_prolog_browser_actor",version:1,io_ack:true,browser_pids:true,answer_terms:state.answerTerms===true}));
      if(state.native&&m.command==="spawn")return nativeSpawn(this,m);
      if(state.native&&m.command==="monitor")return nativeMonitor(this,m);
      if(state.native&&m.command==="exit")return nativeStop(this,String(m.pid),String(m.reason||"true"));
      if(m.command==="spawn"||m.command==="toplevel_spawn") {
        const id=String(++state.next),reply={type:"spawned",pid:id,request_id:m.request_id};state.live.add(id);
        if(state.mode==="omit")delete reply.request_id;
        if(state.mode==="error")return setImmediate(()=>this.emit({type:"error",request_id:m.request_id,data:"remote_original"}));
        const mode=state.mode; const finish=()=>{if(mode==="early"){state.live.delete(id);this.emit({type:"down",pid:id,ref:"not-our-monitor",reason:"true"});}this.emit(reply);};
        if(state.mode==="hold")state.held.push({reply,finish});else setImmediate(finish);
      } else if(m.command==="exit") {state.live.delete(String(m.pid));host.swiWasmActorMonitors.slice().forEach(w=>{if(String(w.pid).includes(String(m.pid)))this.emit({type:"down",pid:m.pid,ref:w.ref,reason:m.reason});});}
      else if(m.command==="monitor"&&!state.live.has(String(m.pid)))setImmediate(()=>this.emit({type:"down",pid:m.pid,ref:m.ref,reason:"no_process"}));
    }
    close(){this.readyState=3;this.onclose();}
  }
  // With state.native the peer keeps the native node's monitor bookkeeping
  // (node_ws.pl, actors.pl stop/1): every actor spawned over the connection
  // is monitored for it with a node-made reference; a browser monitor is
  // accepted only while the actor lives, and refused once it has ended; when
  // an actor stops, the browser monitors' downs are sent first and the
  // connection's own down last. An actor whose goal is `true` ends at once,
  // its down after its spawned reply, or before it with state.earlyDown.
  state.nodeMonitors=[];
  function nativeStop(socket,id,reason) {
    if(!state.live.delete(id))return;
    state.nodeMonitors.filter(w=>w.pid===id).forEach(w=>socket.emit({type:"down",pid:id,ref:w.ref,reason}));
    state.nodeMonitors=state.nodeMonitors.filter(w=>w.pid!==id);
    socket.emit({type:"down",pid:id,ref:"9"+id,reason});
  }
  function nativeSpawn(socket,m) {
    const id=String(++state.next),reply={type:"spawned",pid:id,request_id:m.request_id};state.live.add(id);
    const ends=m.goal==="true";
    setImmediate(()=>{
      if(ends&&state.earlyDown)nativeStop(socket,id,"true");
      socket.emit(reply);
      if(ends&&!state.earlyDown)nativeStop(socket,id,"true");   // before the browser's monitor can arrive
    });
  }
  function nativeMonitor(socket,m) {
    const id=String(m.pid);
    if(state.live.has(id))state.nodeMonitors.push({pid:id,ref:m.ref});
    else setImmediate(()=>socket.emit({type:"error",pid:id,data:"authorization_error(anonymous,actor("+id+"))"}));
  }
  global.WebSocket=Socket;
  return {...state,state,restore(){global.WebSocket=originalWS;}};
}

// monitor(true) on a remote spawn: the down arrives however quickly the actor
// ends, and once. The peer behaves as the native node does (state.native).
async function remoteSpawnMonitorContract(run,host,check,main=false) {
  const peer=remoteNamingPeer(host),state=peer.state,node="http://remote.test";
  state.native=true;
  const errors=[];const log=host.log;host.log=function(level,...rest){if(level==="error")errors.push(rest[0]);return log?log.call(this,level,...rest):undefined;};
  try {
    const quick="spawn(true,P,[node('"+node+"'),monitor(true)]),receive({down(P,P,true)->true},[timeout(2),on_timeout(fail)])";
    const monitorCommands=()=>state.commands.filter(m=>m.command==="monitor").length,commandsBefore=monitorCommands();
    check(await run(quick),"an actor that ends at once still reports its down to monitor(true)");
    state.earlyDown=true;
    check(await run(quick),"a down that arrives before spawned is reported to monitor(true)");
    state.earlyDown=false;
    check(await run("spawn(receive({stop->true}),P,[node('"+node+"'),monitor(true)]),exit(P,kill),receive({down(P,P,kill)->true},[timeout(2),on_timeout(fail)]),receive({down(_,_,_)->fail},[timeout(0.3),on_timeout(true)])"),"a living actor's monitor(true) reports one down, not two, with the node's reason");
    check(monitorCommands()===commandsBefore,"monitor(true) sends the node no monitor command: the node's own down serves it");
    // The Worker harness cannot yet run an explicit remote monitor/2 (it
    // fails there with or without this contract), so only the main host
    // checks a monitor placed after the end.
    if(main)check(await run("spawn(true,P,[node('"+node+"')]),receive({never->true},[timeout(0.2),on_timeout(true)]),monitor(P,R),receive({down(P,R,no_process)->true},[timeout(2),on_timeout(fail)])"),"monitor/2 on a remote actor known to have ended reports no_process at once");
    check(!host.swiWasmActorMonitors.some(m=>String(m.pid).includes("remote.test")),"no remote monitor is left waiting");
  } finally {host.log=log;peer.restore();}
}
function remoteSynchronousPeer(host) {
  const peer=remoteNamingPeer(host),state=peer.state,Socket=global.WebSocket;
  state.sync=true;state.answers=[];state.requests=[];
  host.callSwiWasmRemoteToplevel=workbenchMethod("callSwiWasmRemoteToplevel","nextSwiWasmRemoteToplevel");
  host.nextSwiWasmRemoteToplevel=workbenchMethod("nextSwiWasmRemoteToplevel","swiWasmStructuredCompound");
  host.toplevelCallOptionsText=workbenchMethod("toplevelCallOptionsText","reportEditorPlaceholderError");
  const localSend=host.sendSwiWasmActorMessage,remoteSend=workbenchMethod("sendSwiWasmActorMessage","sendSwiWasmActorMessageDelayed");
  global.parseSwiWasmQualifiedServiceAddress=()=>null;
  host.sendSwiWasmActorMessage=function(to,...args){return this.parseSwiWasmRemoteActorPid(this.resolveSwiWasmActorTarget(to))?remoteSend.call(this,to,...args):localSend.call(this,to,...args);};
  host.routeSwiWasmActorMessage=(_from,to,message)=>host.sendSwiWasmActorMessage(to,message);
  host.deliverSwiWasmRemoteResult=(message,target)=>host.sendSwiWasmActorMessage(target||state.owner,message);
  const send=Socket.prototype.send;
  Socket.prototype.send=function(text){
    const m=JSON.parse(text);send.call(this,text);
    if((m.command==="send"&&/\$call|\$next/.test(m.message))||m.command==="toplevel_call"||m.command==="toplevel_next") {
      state.requests.push(m);host.shutdownStopSeen=true;
      const plan=state.answers.shift();if(!plan)return;
      const ref=/['"]?\$request_ref['"]?\((\d+)\)/.exec(m.message||"");
      const node=new URL(state.node||"http://sync.test").origin;
      const pid=m.pid+"@'"+node+"'";
      setTimeout(()=>{
        if(plan.close){this.close();return;}
        if(plan.down){state.live.delete(String(m.pid));host.swiWasmActorMonitors.slice().filter(w=>host.parseSwiWasmRemoteActorPid(w.pid)?.pid===String(m.pid)).forEach(w=>this.emit({type:"down",pid:m.pid,ref:w.ref,reason:plan.down}));return;}
        if(plan.frame){this.emit({...plan.frame,pid:m.pid});return;}
        const payload=plan.payload.replaceAll("PID",pid);
        if(m.command!=="send")this.emit({type:"success",pid:m.pid,data:["async_ok"],more:false,...(state.answerTerms?{term:"[async_ok]"}:{})});
        else this.emit({type:"actor_message",target:m.browser_from,message:ref?"'$toplevel_reply'("+ref[1]+","+payload+")":payload});
      },plan.delay||0);
    }
  };
  return peer;
}
async function asynchronousAnswerContract(run,host,check) {
  const peer=remoteSynchronousPeer(host),state=peer.state;
  state.owner=host.testOwner;state.answerTerms=true;
  const frame=(type,term,extra={})=>({frame:{type,term,more:false,data:["wrong_display"],...extra}});
  async function request(expected,label,next=false) {
    const command=next?"toplevel_next(P)":"toplevel_call(P,true)";
    check(await run("user:answer_pid(P),"+command+",term_string(Expected,"+JSON.stringify(expected)+",[double_quotes(string),variable_names(['P'=P])]),receive({Expected->true},[timeout(1),on_timeout(fail)])"),label);
  }
  try {
    check(await run("toplevel_spawn(P,[node('http://sync.test'),session(true)]),assertz(user:answer_pid(P))"),"asynchronous answer fixture negotiates canonical payloads");
    check(host.swiWasmRemoteActorConnections['http://sync.test'].answerTerms&&state.commands.some(m=>m.command==="transport_hello"&&m.answer_terms===true),"canonical capability is requested and acknowledged");
    state.answers=[frame("success",String.raw`[row(pair(X,X),'a b',"ab",'$VAR'(1),f('x(y)')),row(pair(Y,Z),plain,"ab",literal,f(ok))]`,{more:true})];
    check(await run("user:answer_pid(P),toplevel_call(P,true),receive({success(P,[row(pair(A,B),'a b',Text,'$VAR'(1),f('x(y)')),row(pair(C,D),plain,Text2,literal,f(ok))],true)->true},[timeout(1),on_timeout(fail)]),A==B,var(A),var(C),var(D),C\\==D,A\\==C,string(Text),atom_string(ab,Text),Text2==Text"),"whole canonical solution list preserves sharing, fresh variables, atoms, strings and literal VAR terms");
    const escaped=String.raw`["a\nb","C:\\tmp\\x","quote\"here"]`;
    state.answers=[frame("success",escaped)];
    await request('success(P,'+escaped+',false)',"canonical strings retain newlines, backslashes and escaped quotes");
    state.answers=[frame("success",'[next("tail")]')];
    await request('success(P,[next("tail")],false)',"paging continuation decodes canonical payload",true);
    state.answers=[frame("error","error(probe(pair(X,X)),context('a b',Y))",{data:"wrong exception"})];
    check(await run("user:answer_pid(P),toplevel_call(P,true),receive({error(P,error(probe(pair(A,B)),context('a b',Detail)))->true},[timeout(1),on_timeout(fail)]),A==B,var(A),var(Detail),A\\==Detail"),"query exception term retains structure and variable sharing");
    state.answers=[frame("failure",undefined),frame("timeout",undefined)];
    await request('failure(P)',"failure remains an ordinary asynchronous answer");
    await request('timeout(P)',"timeout event remains unchanged");
    for(const bad of [undefined,42,{}]) {
      state.answers=[frame("success",bad)];
      await request('error(P,remote_answer_protocol_error(missing_term))',"missing/nontext canonical payload reports explicit error without legacy reconstruction");
    }
    for(const [type,term] of [["success","["],["success","not_a_list"],["error","["]]) {
      state.answers=[frame(type,term)];
      await request('error(P,remote_answer_protocol_error(invalid_term))',"invalid "+type+" canonical payload is reported as an ordinary error answer");
    }
    state.answers=[frame("success",'[ok]')];
    await request('success(P,[ok],false)',"engine remains usable after malformed canonical replies");
    // No acknowledgement means the existing display-field decoder remains in use.
    state.answerTerms=false;
    check(await run("toplevel_spawn(P,[node('http://legacy-answers.test'),session(true)]),retractall(user:answer_pid(_)),assertz(user:answer_pid(P))"),"legacy peer without canonical capability still starts");
    state.answers=[frame("success","[ignored]",{data:["legacy_ok"]}),frame("error",undefined,{data:"legacy error"})];
    await request('success(P,[legacy_ok],false)',"legacy success display fields retain their existing interpretation");
    await request("error(P,remote_error('legacy error'))","legacy exception fallback remains remote_error text");
    const calls=state.commands.filter(m=>m.command==="toplevel_call");
    if(calls.length)check(calls.filter(m=>String(m.pid)==="4001").every(m=>m.options.includes("format(prolog)"))&&calls.filter(m=>String(m.pid)==="4002").every(m=>!m.options.includes("format(")),"main requests Prolog templates only after canonical negotiation and leaves legacy format unchanged");
    check(host.swiWasmActorMonitors.length===0,"asynchronous decoding introduces no monitors or waits");
  } finally {peer.restore();}
}

async function remoteSynchronousContract(run,host,check) {
  const peer=remoteSynchronousPeer(host),state=peer.state,node="http://sync.test",Socket=global.WebSocket;
  state.owner=host.testOwner;state.node=node;state.answerTerms=true;
  const answer=(payload,delay=0)=>({payload,delay});
  try {
    check(await run("spawn(receive({stop->true}),Other,[link(false)]),monitor(Other,OtherRef),assertz(user:remote_other(Other,OtherRef)),toplevel_spawn(P,[node('"+node+"'),session(true)]),assertz(user:remote_sync_pid(P))"),"remote fixture shares an ordinary browser transport and preserves unrelated local monitor");
    state.answers=[answer("success(PID,[a,b],true)"),answer("success(PID,[c],false)")];
    check(await run("user:remote_sync_pid(P),toplevel_call_synch(P,member(X,[a,b,c]),success(P,[a,b],true),[template(X),limit(2)]),toplevel_next_synch(P,success(P,[c],false)),var(X)"),"remote synchronous call and next preserve paging and caller variable independence");
    check(state.sockets[0].protocol==="web-prolog-sync-v1"&&state.requests.every(m=>m.command==="send"&&m.browser_from===state.owner&&m.message.includes("$request_ref")),"correlated commands use negotiated socket and caller-targeted actor transport");
    state.answers=[answer("success(PID,[pair(V,V)],false)"),answer("failure(PID)"),answer("error(PID,error(probe_error,context(remote,Detail)))")];
    check(await run("user:remote_sync_pid(P),toplevel_call_synch(P,pair(X,Y),success(P,[pair(A,B)],false),[template(pair(X,Y))]),A==B,var(A),var(X),var(Y),toplevel_call_synch(P,fail,failure(P)),toplevel_call_synch(P,throw(probe_error),error(P,error(probe_error,context(remote,Detail)))),var(Detail)"),"canonical actor messages retain nonground sharing, failure and exception terms");
    state.answers=[answer("success(PID,[old],false)",30),answer("success(PID,[fresh],false)",60)];
    check(await run("user:remote_sync_pid(P),self(Self),Self!unrelated(kept),Self!success(P,[async_kept],false),toplevel_call_synch(P,sleep(1),Early,[timeout(0)]),var(Early),toplevel_call_synch(P,true,success(P,[fresh],false),[timeout(1)]),receive({success(P,[async_kept],false)->true}),receive({unrelated(kept)->true})"),"remote timeout leaves query running and next wait discards stale tagged reply");
    state.answers=[answer("success(PID,[old],false)",5),answer("success(PID,[old],false)",5),answer("success(PID,[old],false)",5),answer("success(PID,[ok],false)",20)];
    check(await run("user:remote_sync_pid(P),toplevel_call_synch(P,true,Early,[timeout(0),on_timeout(Early=waiting)]),Early==waiting,\\+toplevel_call_synch(P,true,_,[timeout(0),on_timeout(fail)]),catch(toplevel_call_synch(P,true,_,[timeout(0),on_timeout(throw(callback_error))]),callback_error,true),toplevel_call_synch(P,true,success(P,[ok],false),[timeout(1)])"),"remote wait callbacks preserve bindings, failure and exceptions");
    state.answers=[answer("success(PID,[ok],false)"),answer("success(PID,[async_ok],false)")];
    check(await run("user:remote_sync_pid(P),\\+toplevel_call_synch(P,true,wrong),self(Self),toplevel_call(P,true,[target(Self)]),receive({success(P,[async_ok],false)->true})"),"output mismatch consumes tagged reply and asynchronous call remains untagged");
    state.sync=false;
    check(await run("toplevel_spawn(Old,[node('http://legacy.test'),session(true)]),assertz(user:legacy_sync_pid(Old))"),"legacy peer remains usable for asynchronous creation");
    const requests=state.requests.length,monitors=host.swiWasmActorMonitors.length;
    check(await run("user:legacy_sync_pid(P),catch((toplevel_call_synch(P,true,_,[timeout(0)]),fail),error(permission_error(use,toplevel_correlation,'http://legacy.test'),_),true),catch((toplevel_next_synch(P,_,[timeout(0)]),fail),error(permission_error(use,toplevel_correlation,'http://legacy.test'),_),true)"),"unsupported peer rejects call and next before query even with zero timeout");
    check(state.requests.length===requests&&host.swiWasmActorMonitors.length===monitors,"unsupported peer sends no query or private monitor");
    // An old server may reject the offered subprotocol before opening. Retry a plain socket for async use only.
    global.WebSocket=class {
      static OPEN=1;
      constructor(url,protocols){if(!protocols)return new Socket(url);this.readyState=0;setImmediate(()=>this.onerror?.());}
      close(){this.readyState=3;}
    };
    const legacy=await host.ensureSwiWasmRemoteActorConnection('http://fallback.test');
    check(legacy.ioAck&&legacy.socket.protocol==="","failed subprotocol upgrade falls back to legacy asynchronous transport");
    global.WebSocket=Socket;
    const active=host.swiWasmRemoteActorConnections[node].socket;
    const protocol=active.protocol;active.protocol="";
    const before=state.requests.length;
    check(await host.sendSwiWasmActorMessage("4001@'"+node+"'","'$call'(true,[])",state.owner,true)===false&&state.requests.length===before,"send rechecks actual socket capability before dispatch");
    active.protocol=protocol;
    state.answers=[{down:"probe_down"}];
    check(await run("user:remote_sync_pid(P),monitor(P,Explicit),catch((toplevel_call_synch(P,true,_),fail),toplevel_down(probe_down),true),receive({down(P,Explicit,probe_down)->true})"),"observed remote death raises toplevel_down and preserves explicit monitor");
    state.sync=true;
    check(await run("toplevel_spawn(P,[node('"+node+"'),session(true)]),retractall(user:remote_sync_pid(_)),assertz(user:remote_sync_pid(P))"),"replacement remote fixture starts");
    state.answers=[{close:true}];
    check(await run("user:remote_sync_pid(P),catch((toplevel_call_synch(P,true,_),fail),toplevel_down(connection_closed),true),user:remote_other(Other,OtherRef),Other!stop,receive({down(Other,OtherRef,true)->true})"),"connection loss interrupts synchronous wait and preserves unrelated monitor");
    check(host.swiWasmActorMonitors.length===0,"all synchronous waits remove their private monitors");
    state.sync=true;
    check(await run("toplevel_spawn(P,[node('"+node+"'),session(true)]),retractall(user:remote_sync_pid(_)),assertz(user:remote_sync_pid(P))"),"remote interruption fixture starts");
    return peer;
  } catch(error) {peer.restore();throw error;}
}

async function remoteAliasCleanupContract(run,host,check) {
  const peer=remoteNamingPeer(host),state=peer.state;
  const node="http://alias.test",other="http://other.test";
  const shadow={swiWasmActorNames:{local:"123",123:"99@'http://alias.test'"},swiWasmNameReservations:{},
    resolveSwiWasmActorTarget(p){return this.swiWasmActorNames[p]||p;},
    parseSwiWasmRemoteActorPid:host.parseSwiWasmRemoteActorPid,parseSwiWasmRemoteToplevelPid:host.parseSwiWasmRemoteToplevelPid};
  host.invalidateSwiWasmRemoteNames.call(shadow,node,undefined,"connection_closed");
  check(shadow.swiWasmActorNames.local==="123"&&!Object.hasOwn(shadow.swiWasmActorNames,"123"),"cleanup inspects stored pids without resolving a numeric alias over a local pid");
  const delivery=host.deliverSwiWasmActorDown;let notifications=[];
  host.deliverSwiWasmActorDown=function(w,r,p,reason){notifications.push({pid:p,reason,primary:this.swiWasmActorNames.primary,spare:this.swiWasmActorNames.spare});return delivery.call(this,w,r,p,reason);};
  try {
    check(await run("spawn(receive({stop->true}),L,[name(local_kept),link(false)]),monitor(L,RL),spawn(true,P,[node('"+node+"')]),register(primary,P),register_service(service_kept,P),monitor(P,RP),spawn(true,S,[node('"+node+"')]),register(spare,S),spawn(true,Q,[node('"+other+"')]),register(other_kept,Q),monitor(Q,RQ),assertz(user:alias_fixture(P,S,Q,L,RP,RQ,RL))"),"alias cleanup fixture includes local, same-node and other-node names, service and explicit monitors");
    const primary=host.swiWasmActorNames.primary,spare=host.swiWasmActorNames.spare,q=host.swiWasmActorNames.other_kept;
    const remote=host.parseSwiWasmRemoteActorPid(primary),monitor=host.swiWasmActorMonitors.find(m=>m.pid===primary);
    const socket=host.swiWasmRemoteActorConnections[node].socket;
    socket.emit({type:"down",pid:remote.pid,ref:monitor.ref,reason:"observed_exit"});
    check(notifications.length===1&&notifications[0].primary===undefined&&notifications[0].spare===spare,"exact-pid removal precedes first observer notification");
    check(await run("user:alias_fixture(P,S,Q,L,RP,RQ,RL),receive({down(P,RP,observed_exit)->whereis(primary,undefined)}),whereis(spare,S),whereis(other_kept,Q),whereis(local_kept,L),whereis_service(service_kept,P),unregister(spare),register(primary,S),monitor(S,RS),assertz(user:alias_spare_ref(RS))"),"observed death removes only matching ordinary alias and permits immediate name reuse");
    socket.emit({type:"down",pid:remote.pid,ref:monitor.ref,reason:"late_old_down"});
    check(host.swiWasmActorNames.primary===spare,"late old down preserves alias reassigned to another pid");
    // Death reported without a matching explicit monitor still withdraws aliases.
    const aliasId=host.parseSwiWasmRemoteActorPid(spare).pid;
    host.swiWasmActorNames.unmonitored_alias=String(9999)+"@'"+node+"'";
    socket.emit({type:"down",pid:"9999",ref:"unknown-ref",reason:"observed_exit"});
    check(!Object.hasOwn(host.swiWasmActorNames,"unmonitored_alias")&&host.swiWasmActorMonitors.some(m=>m.pid===spare),"unmatched down cleans exact alias without consuming another pid's monitor");
    socket.close();
    check(notifications.at(-1).primary===undefined&&notifications.at(-1).spare===undefined,"connection cleanup precedes connection-loss notification");
    check(await run("user:alias_fixture(P,S,Q,L,RP,RQ,RL),user:alias_spare_ref(RS),receive({down(S,RS,connection_closed)->whereis(primary,undefined)}),whereis(other_kept,Q),whereis(local_kept,L),whereis_service(service_kept,P),unregister(other_kept),register(primary,Q),whereis(primary,Q)"),"connection loss clears its node and preserves local names, other nodes and services");
    check(host.swiWasmActorMonitors.length===2&&host.swiWasmActorMonitors.some(m=>m.pid===q),"other-node and local explicit monitors survive connection loss");
    check(await run("user:alias_fixture(_,_,Q,L,_,RQ,RL),exit(Q,kill),receive({down(Q,RQ,kill)->true}),whereis(primary,undefined),L!stop,receive({down(L,RL,true)->true}),unregister_service(service_kept)"),"reused other-node name cleans on its own event and unrelated local monitor still delivers");
    check(host.swiWasmActorMonitors.length===0&&Object.keys(host.swiWasmActorNames).length===0,"alias cleanup tests leave no ordinary names or monitors");
  } finally {host.deliverSwiWasmActorDown=delivery;peer.restore();}
}

async function remoteNamedCreationContract(run,host,check,owner) {
  const peer=remoteNamingPeer(host),state=peer.state,node="http://remote.test";
  try {
    check(await run("spawn(receive({never->true}),U,[name(held),link(false)]),assertz(user:remote_unrelated(U)),monitor(U,UR),assertz(user:remote_unrelated_ref(UR))"),"remote fixture retains local actor and monitor");
    const before=state.commands.length;
    check(await run("catch((spawn(true,_,[node('"+node+"'),name(held)]),fail),error(permission_error(register,actor_name,held),_),true)"),"remote name collision rejected before dispatch");
    check(state.commands.length===before,"collision performs no connection or remote creation");
    check(await run("spawn(receive({stop->true}),P,[node('"+node+"'),name(remote),monitor(true)]),whereis(remote,P),assertz(user:remote_named(P))"),"remote ordinary spawn publishes caller alias and preserves spawn monitor");
    const named=Object.values(host.swiWasmActorNames).find(p=>String(p).includes("remote.test"));
    check(state.commands.some(m=>m.command==="spawn"&&m.request_id)&&!JSON.stringify(state.commands).includes("name(remote)"),"correlation sent and name remains browser-local");
    check(await run("user:remote_named(P),exit(P,kill),receive({down(P,P,kill)->true}),unregister(remote)"),"remote spawn-time monitor preserved after commit");
    state.mode="omit";
    check(await run("catch((spawn(true,_,[node('"+node+"'),name(legacy)]),fail),_,true),whereis(legacy,undefined)"),"named creation rejects missing request id without publishing alias");
    const ambiguous=state.next;
    check(state.live.has(String(ambiguous)),"uncorrelated pid is not incorrectly claimed or killed");state.live.delete(String(ambiguous));
    check(await run("spawn(true,_,[node('"+node+"')])"),"unnamed legacy spawn still accepts uncorrelated acknowledgement");state.live.clear();
    state.mode="error";
    check(await run("catch((spawn(true,_,[node('"+node+"'),name(retry)]),fail),_,true),whereis(retry,undefined)"),"correlated remote error releases reservation");state.live.clear();
    state.mode="normal";
    const publish=host.publishSwiWasmName;
    host.publishSwiWasmName=function(...args){const r=this.swiWasmNameReservations[args[2]];this.invalidateSwiWasmRemoteNames(r.remoteNode,r.remoteId,"terminated");return publish.apply(this,args);};
    try {check(await run("catch((spawn(true,_,[node('"+node+"'),name(retry)]),fail),error(remote_spawn_failed(terminated),_),true),whereis(retry,undefined)"),"observed death before publication rejects alias");}finally{host.publishSwiWasmName=publish;}
    check(state.live.size===0,"publication failure terminates acknowledged pid");
    host.publishSwiWasmName=function(...args){state.sockets.at(-1).close();return publish.apply(this,args);};
    try{check(await run("catch((toplevel_spawn(_,[node('"+node+"'),name(retry)]),fail),error(remote_spawn_failed(connection_closed),_),true),whereis(retry,undefined)"),"connection loss before publication rejects remote toplevel alias");}finally{host.publishSwiWasmName=publish;}
    state.mode="early";
    check(await run("catch((spawn(true,_,[node('"+node+"'),name(retry)]),fail),error(remote_spawn_failed(terminated),_),true),whereis(retry,undefined)"),"down received before acknowledgement blocks later publication");
    state.mode="normal";
    const monitor=host.monitorSwiWasmActor;
    host.monitorSwiWasmActor=function(w,p,r){if(String(p).includes("remote.test"))throw new Error("remote_monitor_original");return monitor.call(this,w,p,r);};
    try {check(await run("catch((spawn(true,_,[node('"+node+"'),name(retry),monitor(true)]),fail),_,true),whereis(retry,undefined)"),"monitor installation exception releases reservation and acknowledged actor");}
    finally {host.monitorSwiWasmActor=monitor;}
    check(await until(()=>state.live.size===0)&&host.swiWasmActorMonitors.length===1,"setup rollback preserves unrelated explicit monitor");
    // Pure coordinator boundaries exercise reordering, retirement before reply,
    // and cancellation after acknowledgement but before Prolog resumes.
    state.mode="hold";
    host.reserveSwiWasmName(owner,"r1","first");const p1=host.spawnSwiWasmRemoteActor(node,"true","",owner);p1.catch(()=>{});
    await until(()=>state.held.length===1);
    // Mix an unnamed request into the same connection.
    check(host.reserveSwiWasmName(owner,"competitor","first")==="collision"&&!host.registerSwiWasmActorName("actor","first",owner),"in-flight remote reservation blocks competing creation and registration");
    const p2=host.spawnSwiWasmRemoteActor(node,"true","","");await until(()=>state.held.length===2);
    const pending=state.sockets.at(-1);pending.emit({type:"error",request_id:"cleanup-error-ref",data:"cleanup rejection"});
    check(host.swiWasmRemoteActorConnections[node].pendingSpawns.length===2,"tagged cleanup error cannot consume a pending spawn");
    state.held[1].finish();const second=await p2;state.held[0].finish();const first=await p1;
    check(first.includes(String(state.held[0].reply.pid))&&second.includes(String(state.held[1].reply.pid)),"reordered replies resolve only their own request");
    check(host.publishSwiWasmName(owner,"r1","first",first)==="published"&&host.whereisSwiWasmActorName("actor","first")==="undefined","publication approval remains hidden and rollback-owned");
    host.releaseSwiWasmName(owner,"r1","first");
    check(!host.commitSwiWasmName(owner,"r1","first"),"cancelled approval cannot later commit");
    check(await until(()=>!state.live.has(String(state.held[0].reply.pid))),"release after acknowledgement reclaims pid before caller publication");
    host.reserveSwiWasmName(owner,"late","late");const late=host.spawnSwiWasmRemoteActor(node,"true","",owner);late.catch(()=>{});await until(()=>state.held.length===3);
    host.releaseSwiWasmName(owner,"late","late");state.held[2].finish();await late.catch(()=>{});
    check(!state.live.has(String(state.held[2].reply.pid))&&host.whereisSwiWasmActorName("actor","late")==="undefined","cancelled creation kills correlated late acknowledgement and cannot publish");
    const connect=host.ensureSwiWasmRemoteActorConnection;const entry=host.swiWasmRemoteActorConnections[node];let ready;
    host.ensureSwiWasmRemoteActorConnection=()=>new Promise(resolve=>ready=resolve);
    host.reserveSwiWasmName(owner,"before_connect","before_connect");
    const cancelled=host.spawnSwiWasmRemoteActor(node,"true","",owner);cancelled.catch(()=>{});
    const commandCount=state.commands.length;host.releaseSwiWasmName(owner,"before_connect","before_connect");ready(entry);
    await cancelled.catch(()=>{});host.ensureSwiWasmRemoteActorConnection=connect;
    check(state.commands.length===commandCount,"cancellation before connection readiness prevents dispatch");
    state.mode="normal";state.live.clear();
    check(await run("toplevel_spawn(P,[node('"+node+"'),name(retry)]),whereis(retry,P),exit(P,kill),unregister(retry),user:remote_unrelated(U),user:remote_unrelated_ref(UR),exit(U,kill),receive({down(U,UR,kill)->true})"),"failed name is reusable for remote toplevel and unrelated monitor survives");
    check(Object.keys(host.swiWasmNameReservations||{}).length===0&&Object.keys(host.swiWasmStartups||{}).length===0,"remote attempts leave no reservations or startup journals");
  } finally {peer.restore();}
}

async function namedCreationContract(run,host,check,main=false) {
  const idle="receive({stop->true})";
  check(await run("spawn("+idle+",P,[name(held),name(ignored),link(false),monitor(true)]),whereis(held,P),whereis(ignored,undefined),register_service(held,P),whereis_service(held,P),assertz(user:named_pid(P))"),"first name wins, monitor and separate service namespace retained");
  const before=host.live().slice().sort(),created=host.created.length;
  for(const [goal,pi] of [["spawn(true,_,[name(held),link(false)])","spawn/3"],["server_spawn(unused,[],_,[name(held),link(false)])","server_spawn/4"],["supervisor_spawn([],_,[name(held),link(false)])","supervisor_spawn/3"],["toplevel_spawn(_,[name(held),link(false)])","toplevel_spawn/2"],["statechart_spawn(_,[src_text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"/></statechart>'),name(held)])","statechart_spawn/2"]]) {
    check(await run("catch(("+goal+",fail),error(permission_error(register,actor_name,held),"+pi+"),true),user:named_pid(P),whereis(held,P)"),pi+" collision preserves existing binding");
  }
  check(host.created.length===created&&JSON.stringify(host.live().slice().sort())===JSON.stringify(before),"collisions create no Workers, including detached wrappers");
  check(await run("user:named_pid(P),P!stop,receive({down(P,P,true)->true}),whereis(held,undefined),whereis_service(held,undefined)"),"termination removes actor and service names and preserves spawn-time monitor reference");
  check(await run("supervisor_spawn([child(ok,[start(receive({never->true})),link(false)]),child(bad,[start(startup_fault),link(false)])],_,[name(retry),link(false)])").catch(()=>false)===false,"failed named supervisor does not succeed");
  check(await until(()=>host.live().length===0),"failed named supervisor rolls back detached descendants");
  check(Object.keys(host.swiWasmNameReservations||{}).length===0&&Object.keys(host.swiWasmStartups||{}).length===0,"failure releases reservation and startup journals");
  check(await run("spawn("+idle+",P,[name(retry),link(false)]),whereis(retry,P),exit(P,kill),whereis(retry,undefined)"),"name reusable immediately after failed supervisor startup");
  const faultAt=host.calls+1;host.options.failAt=faultAt;
  check(await run("catch((spawn("+idle+",_,[name(retry),link(false)]),fail),_,true),whereis(retry,undefined)"),"exception after Worker construction rolls back the named attempt");
  host.options.failAt=0;
  check(await until(()=>host.live().length===0)&&Object.keys(host.swiWasmNameReservations||{}).length===0,"post-construction failure leaves no actor or reservation");
  // Check pid sharing without allowing an unbound destination into the child.
  check(await run("self(Parent),spawn(Parent!seen(P),P,[name(pid_share),monitor(true)]),receive({seen(Seen)->true}),receive({down(P,P,true)->true}),Seen==P,whereis(pid_share,undefined)"),"pid sharing and early successful termination do not leave a stale alias");
  const publication=host.publishSwiWasmName;
  host.publishSwiWasmName=function(owner,token,name,...rest){return name==="publication_fault"?"collision":publication.call(this,owner,token,name,...rest);};
  try {
    check(await run("catch((spawn("+idle+",_,[name(publication_fault),link(false),monitor(true)]),fail),error(permission_error(register,actor_name,publication_fault),spawn/3),true),whereis(publication_fault,undefined)"),"publication failure after monitoring raises the name error");
    check(await until(()=>host.live().length===0&&host.swiWasmActorMonitors.length===0)&&Object.keys(host.swiWasmNameReservations).length===0,"publication rollback stops detached actor, withdraws monitor and releases name");
  } finally {host.publishSwiWasmName=publication;}
  const commit=global.self.swiWasmNameCommit;
  global.self.swiWasmNameCommit=function(token,name){if(name==="commit_boundary")throw new Error("commit_interrupted");return commit(token,name);};
  try {
    check(await run("catch((spawn("+idle+",_,[name(commit_boundary),link(false),monitor(true)]),E=unexpected_success),E,true),term_string(E,Text),sub_string(Text,_,_,_,commit_interrupted),whereis(commit_boundary,undefined)"),"interruption after publication approval retains rollback ownership");
    check(await until(()=>host.live().length===0&&host.swiWasmActorMonitors.length===0)&&Object.keys(host.swiWasmNameReservations).length===0,"interrupted commit leaves no actor, monitor, alias or reservation");
  } finally {global.self.swiWasmNameCommit=commit;}
  const raceStart=host.created.length;
  const racer="catch((spawn(receive({never->true}),Winner,[name(race_name),link(false)]),Outcome=won(Winner)),error(permission_error(register,actor_name,race_name),_),Outcome=lost),Parent!race_result(Outcome)";
  check(await run("self(Parent),spawn(("+racer+"),A,[monitor(true)]),spawn(("+racer+"),B,[monitor(true)]),receive({race_result(One)->true}),receive({race_result(Two)->true}),(One=won(W),Two==lost;Two=won(W),One==lost),whereis(race_name,W),exit(W,kill),receive({down(A,A,_)->true}),receive({down(B,B,_)->true}),whereis(race_name,undefined)"),"two real creator Workers yield one winner and one collision");
  check(host.created.length===raceStart+3&&await until(()=>host.live().length===0),"competing creators start exactly one named child and leave no actors");
  check(await run("toplevel_spawn(P,[name(named_top),session(true),monitor(true)]),whereis(named_top,P),toplevel_halt(P),receive({down(P,P,_)->true}),whereis(named_top,undefined)"),"named toplevel publishes and removes its alias");
  check(await run("server_spawn(named_callback,[],P,[name(named_server),src_text('named_callback(_,S,ok,S).'),monitor(true)]),whereis(named_server,P),server_request(P,ping,ok),server_halt(P,_),receive({down(P,P,_)->true}),whereis(named_server,undefined)"),"named server retains request and shutdown behaviour");
  if(main) {
    check(await run("\\+ statechart_spawn(wrong_pid,[name(bound_chart),trace(false),src_text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"/></statechart>')]),\\+ statechart_wasm:statechart_running,whereis(bound_chart,undefined)"),"main chart output mismatch rolls back chart and reservation");
    check(await run("statechart_spawn(P,[name(named_chart),trace(false),src_text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"/></statechart>')]),P==statechart,whereis(named_chart,P),statechart_halt(P,stopped),whereis(named_chart,undefined)"),"main-engine chart retains fixed pid and releases its name on halt");
  } else {
    check(await run("statechart_spawn(P,[name(named_chart),trace(false),monitor(true),src_text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"/></statechart>') ]),canonical_pid(P,CP),whereis(named_chart,CP),exit(P,kill),receive({down(CP,P,_)->true}),whereis(named_chart,undefined)"),"Worker chart publishes and releases its name");
  }
  check(await until(()=>host.live().length===0)&&Object.keys(host.swiWasmNameReservations||{}).length===0,"all named test actors and reservations reclaimed");
}

const shutdownProbeSource="shutdown_probe(work(Delay,Tag),Parent,done(Tag),Parent) :- Parent!entered(Tag),sleep(Delay),Parent!completed(Tag).\nshutdown_probe(ping,Parent,pong,Parent).";
async function synchronousToplevelContract(run,host,check) {
  if(testHost && testHost.synchronousTutorial) await testHost.synchronousTutorial(run,check);
  check(await run("self(Self),spawn(receive({stop->true}),Other,[link(false)]),monitor(Other,OR),assertz(user:sync_other(Other,OR)),toplevel_spawn(P,[session(true),target(Other),link(false)]),assertz(user:sync_pid(P)),toplevel_call_synch(P,X=ok,success(P,[ok],false),[template(X)]),var(X)"),"synchronous call overrides retained target and keeps caller goal variables independent");
  check(await run("user:sync_pid(P),toplevel_call_synch(P,member(X,[a,b,c]),success(P,[a,b],true),[template(X),limit(2)]),toplevel_next_synch(P,success(P,[c],_),[limit(1)])"),"synchronous paging correlates call and next answers");
  check(await run("user:sync_pid(P),toplevel_call_synch(P,fail,failure(P)),toplevel_call_synch(P,throw(probe_error),error(P,probe_error))"),"failure and query exception retain answer terms");
  check(await run("user:sync_pid(P),toplevel_call_synch(P,(member(X,[a,b]);throw(later_error)),success(P,[a,b],true),[template(X),limit(3)]),toplevel_next_synch(P,error(P,later_error))"),"deferred error uses next request reference");
  check(await run("user:sync_pid(P),toplevel_call_synch(P,sleep(0.1),Early,[timeout(0)]),var(Early),toplevel_call_synch(P,true,success(P,[true],false))"),"timeout leaves query running and later call skips stale answer");
  check(await run("user:sync_pid(P),toplevel_call_synch(P,sleep(0.1),Early,[timeout(0),on_timeout(Early=waiting)]),Early==waiting,toplevel_call_synch(P,true,success(P,[true],false)),\\+toplevel_call_synch(P,sleep(0.1),_,[timeout(0),on_timeout(fail)]),toplevel_call_synch(P,true,success(P,[true],false)),catch(toplevel_call_synch(P,sleep(0.1),_,[timeout(0),on_timeout(throw(callback_error))]),callback_error,true),toplevel_call_synch(P,true,success(P,[true],false))"),"timeout callback bindings, failure and exception preserved with retry");
  check(await run("user:sync_pid(P),\\+toplevel_call_synch(P,true,wrong),self(Self),toplevel_call(P,true,[target(Self)]),receive({success(P,[true],false)->true}),toplevel_call_synch(P,member(X,[a,b]),success(P,[a],true),[template(X),limit(1)]),toplevel_next(P),receive({success(P,[b],_)->true})"),"output mismatch consumes reply; asynchronous call and next retain ordinary messages");
  const originalSend=host.sendSwiWasmActorMessage;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("$call"))throw new Error("sync_send_original");return originalSend.call(this,to,text,...rest);};
  try {
    check(await run("user:sync_pid(P),catch((toplevel_call_synch(P,true,_),fail),E,(term_string(E,T),(sub_string(T,_,_,_,sync_send_original)->true;M:=workerTestError(#E),M==sync_send_original)))"),"synchronous send error is preserved");
    check(host.swiWasmActorMonitors.length===1,"synchronous send error withdraws only private monitor");
  } finally {host.sendSwiWasmActorMessage=originalSend;}
  const created=host.created.length;
  for(const [options,error] of [["[target(other)]","domain_error(synchronous_toplevel_target,other)"],["[target(_)]","instantiation_error"],["[limit(1),limit(0)]","type_error(positive_integer,0)"],["[unknown(x)]","domain_error(toplevel_call_synch_option,unknown(x))"],["[io_target(other)]","domain_error(toplevel_call_synch_option,io_target(other))"],["[timeout(bad)]","type_error(number,bad)"],["[once(true)|bad]","type_error(list,_)"]]) {
    check(await run("user:sync_pid(P),catch((toplevel_call_synch(P,true,_,"+options+"),fail),error("+error+",_),true)"),"reject invalid synchronous options "+options);
  }
  check(await run("catch((toplevel_next_synch(remote_toplevel(node,123),_,[timeout(0)]),fail),error(permission_error(use,toplevel_correlation,_),_),true)"),"unsupported pid forms rejected before dispatch");
  check(host.created.length===created,"invalid calls have no creation side effects");
  check(await run("toplevel_spawn(T,[session(true),time_limit(0.05),link(false)]),toplevel_call_synch(T,receive({never->true}),error(T,error(resource_error(time),_))),toplevel_call_synch(T,true,success(T,[true],false)),toplevel_call_synch(T,(X=first;receive({never->true}),X=late),success(T,[first],true),[template(X),limit(1)]),toplevel_next_synch(T,error(T,error(resource_error(time),_))),monitor(T,MT),toplevel_halt(T),receive({down(T,MT,_)->true})"),"execution time-limit error is correlated and session remains usable");
  check(await run("self(Self),spawn(receive({'$call'(_,_)->exit(sync_down)}),D,[link(false)]),catch((toplevel_call_synch(D,true,_),fail),toplevel_down(sync_down),true),Self!kept(data),user:sync_pid(P),toplevel_call_synch(P,true,success(P,[true],false)),receive({kept(data)->true}),monitor(P,MP),toplevel_halt(P),receive({down(P,MP,_)->true}),user:sync_other(Other,OR),Other!stop,receive({down(Other,OR,true)->true})"),"termination reported and unrelated actor, monitor and message preserved");
  check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,"synchronous tests leave no actors or monitors");
}
async function rpcHeaderContract(W,check,main) {
  const requests=[],originalFetch=global.fetch;
  let host,engine,run;
  function fetchPeer(url,options={}) {
    const parsed=new URL(url),goal=parsed.searchParams.get("wire_goal")||"";
    requests.push({url:parsed,headers:options.headers||{}});
    if(parsed.pathname==="/source.pl")return Promise.resolve({ok:true,text:async()=>"helper(ok)."});
    const body=goal.includes("fixture_pages") ? (parsed.searchParams.get("offset")==="0" ? "success([v(a)],true)." : "success([v(b)],false).") : "success([v(ok)],false).";
    return Promise.resolve({ok:true,text:async()=>"% swi_text_1\n"+body});
  }
  try {
    global.resolveBrowserRpcBaseUri=runtime.helpers.resolveBrowserRpcBaseUri;
    global.resolveBrowserRpcLoadUri=runtime.helpers.resolveBrowserRpcLoadUri;
    global.window.location={origin:"https://example.org"};
    if(main) {
      const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
      const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
      engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
      engine.FS.writeFile("/rpc_deadlines.pl",source);engine.prolog.query("use_module('/rpc_deadlines.pl')").once();
      global.self.encodeURIComponent=encodeURIComponent;
      global.self.swiResolveRpcBase=runtime.helpers.resolveBrowserRpcBaseUri;
      global.self.swiResolveRpcLoadUri=runtime.helpers.resolveBrowserRpcLoadUri;
      global.self.swiEnsureFinalFullStop=text=>String(text).replace(/\.?$/,'.');
      global.self.swiRpcGet=url=>{requests.push({url:new URL(runtime.helpers.resolveBrowserRpcLoadUri(url),"https://example.org"),headers:{}});return "helper(ok).";};
      const asyncText=runtimeSource.slice(runtimeSource.indexOf("            window.swiRpcGetAsync = function"),runtimeSource.indexOf("            window.swiAbortRpc = function"));
      Function("typedRpcAnswer","window","fetch",asyncText)(runtime.helpers.typedRpcAnswer,global.self,fetchPeer);
      const storeText=runtimeSource.slice(runtimeSource.indexOf("            window._swiPromiseStore = "),runtimeSource.indexOf('            return this.loadSwiWasmEngineBundle().then(function() {',runtimeSource.indexOf("            window.swiPromiseStart = function")));
      let next=8100000000;
      Function("typedRpcAnswer","self","window","fetch",storeText)(runtime.helpers.typedRpcAnswer,{makeBrowserPromiseRef:()=>String(next++)},global.self,fetchPeer);
      global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
      run=async goal=>{let count=0;await engine.prolog.forEach(goal,()=>count++);return count===1;};
    } else {
      host=scopedWorkerCoordinator(W);
      host.requestSwiWasmWorkerRpc=workbenchMethod("requestSwiWasmWorkerRpc","swiWasmRemoteWsUrl");
      host.loadSwiWasmUriSource=workbenchMethod("loadSwiWasmUriSource","loadSwiWasmStatechartSource");
      host.swiWasmRemoteNodeUrl=x=>String(x).replace(/^\'|\'$/g,"");
      await startToplevel(W);global.fetch=fetchPeer;
      run=async goal=>{
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,5000);const answer=replies()[n]||"";
        if(!/\[checked\],false\)/.test(answer))console.log(answer);
        return /\[checked\],false\)/.test(answer);
      };
    }
    {const first=requests.length;check(await run("rpc('https://example.org',X=ok,[request_header('X-Empty'=[]),request_header('X-List'=['狐','狸'])]),X==ok"),"empty and Unicode character-list fields");
    const bytes=Buffer.from('狐狸','utf8').toString('latin1');check(requests.length===first+1&&requests[first].headers['x-empty']===''&&requests[first].headers['x-list']===bytes,"character-list fields normalize to wire bytes");}
    {const first=requests.length;check(await run("rpc('https://example.org',X=ok,[request_header('X-Test'='狐狸')]),X==ok"),"Unicode HTTP field");
    const bytes=Buffer.from('狐狸','utf8').toString('latin1');check(requests.length===first+1&&requests[first].headers['x-test']===bytes,"Unicode HTTP fields use UTF-8 bytes");}
    {const first=requests.length;check(await run("rpc('https://example.org',X=ok,[request_header('X-Test'=[v,a,l,u,e])]),X==ok"),"character-list request field");
    check(requests.length>first&&requests.slice(first).every(r=>Object.entries({"x-test": "value"}).every(([k,v])=>r.headers[k]===v)),"character-list request field reaches fetch");}
    {const first=requests.length;check(await run("findall(X,rpc('https://example.org',fixture_pages(X),[limit(1),request_header('X-Test'=first),request_header('x-test'=later),authorization(bearer(first)),request_header('Authorization'=later),user_agent(agent),request_header('User-Agent'=later)]),[a,b])"),"first field precedence retained on every page");
    check(requests.length>first&&requests.slice(first).every(r=>Object.entries({"x-test": "first", "authorization": "Bearer first", "user-agent": "agent"}).every(([k,v])=>r.headers[k]===v)),"first field precedence retained on every page reaches fetch");}
    {const first=requests.length;check(await run("promise('https://example.org',X=ok,Ref,[template(v(X)),request_header('Authorization'='Custom first'),authorization(bearer(later)),request_header('User-Agent'=first),user_agent(later)]),yield(Ref,success([v(ok)],false)),var(X)"),"explicit fields precede promise aliases");
    check(requests.length>first&&requests.slice(first).every(r=>Object.entries({"authorization": "Custom first", "user-agent": "first"}).every(([k,v])=>r.headers[k]===v)),"explicit fields precede promise aliases reaches fetch");}
    {const first=requests.length;check(await run("rpc('https://example.org',X=ok,[authorization(basic(user,\"password\"))]),X==ok"),"Basic authentication");
    check(requests.length>first&&requests.slice(first).every(r=>Object.entries({"authorization": "Basic dXNlcjpwYXNzd29yZA=="}).every(([k,v])=>r.headers[k]===v)),"Basic authentication reaches fetch");}
    {const first=requests.length;check(await run("promise('https://example.org',X=ok,Ref,[template(v(X)),authorization(basic('r\u00e4v','p\u00e4ss'))]),yield(Ref,success([v(ok)],false))"),"UTF-8 Basic authentication in promise");
    check(requests.length>first&&requests.slice(first).every(r=>Object.entries({"authorization": "Basic csOkdjpww6Rzcw=="}).every(([k,v])=>r.headers[k]===v)),"UTF-8 Basic authentication in promise reaches fetch");}
    {const first=requests.length;check(await run("rpc('https://example.org',X=ok,[request_header('X-Empty'='')]),X==ok"),"explicit empty field");
    check(requests.length>first&&requests.slice(first).every(r=>Object.entries({"x-empty": ""}).every(([k,v])=>r.headers[k]===v)),"explicit empty field reaches fetch");}
    {const first=requests.length;
    check(await run("rpc('https://example.org',helper(X),[src_uri('https://n1.elfenbenstornet.se/source.pl'),authorization(bearer(secret)),request_header('X-Test'=rpc_only)]),X==ok"),"source fetched independently");
    check(requests.length===first+2&&Object.keys(requests[first].headers).length===0&&requests[first+1].headers.authorization==="Bearer secret","RPC fields stay out of source fetching");}
  } finally {global.fetch=originalFetch;if(host)await host.stop();}
}
async function rpcDeadlineContract(W,check,main) {
  const requests=[],originalFetch=global.fetch;
  let host,engine,run;
  function fetchPeer(url,options={}) {
    const parsed=new URL(url),goal=parsed.searchParams.get("wire_goal")||"";
    requests.push(parsed);
    const aborted=()=>new Promise((resolve,reject)=>{
      if(options.signal.aborted)reject(new Error("aborted"));
      else options.signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});
    });
    if(goal.includes("fixture_headers"))return aborted();
    return Promise.resolve({ok:true,text:()=>{
      if(goal.includes("fixture_body"))return aborted();
      if(goal.includes("fixture_resource"))return Promise.resolve("% swi_text_1\nerror(error(resource_error(time),fixture)).");
      if(goal.includes("fixture_pages"))return new Promise(resolve=>setTimeout(()=>resolve(parsed.searchParams.get("offset")==="0"?"% swi_text_1\nsuccess([v(a)],true).":"% swi_text_1\nsuccess([v(b)],false)."),20));
      return Promise.resolve("% swi_text_1\nsuccess([v(ok)],false).");
    }});
  }
  try {
    global.resolveBrowserRpcBaseUri=runtime.helpers.resolveBrowserRpcBaseUri;
    global.window.location={origin:"https://example.org"};
    if(main) {
      const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
      const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
      engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
      engine.FS.writeFile("/rpc_deadlines.pl",source);engine.prolog.query("use_module('/rpc_deadlines.pl')").once();
      global.self.encodeURIComponent=encodeURIComponent;
      global.self.swiResolveRpcBase=runtime.helpers.resolveBrowserRpcBaseUri;
      global.self.swiResolveRpcLoadUri=x=>x;
      global.self.swiEnsureFinalFullStop=text=>String(text).replace(/\.?$/,'.');
      global.self.swiRpcGet=()=>"helper(ok).";
      const asyncText=runtimeSource.slice(runtimeSource.indexOf("            window.swiRpcGetAsync = function"),runtimeSource.indexOf("            window.swiAbortRpc = function"));
      Function("typedRpcAnswer","window","fetch",asyncText)(runtime.helpers.typedRpcAnswer,global.self,fetchPeer);
      const storeText=runtimeSource.slice(runtimeSource.indexOf("            window._swiPromiseStore = "),runtimeSource.indexOf('            return this.loadSwiWasmEngineBundle().then(function() {',runtimeSource.indexOf("            window.swiPromiseStart = function")));
      let next=8100000000;
      Function("typedRpcAnswer","self","window","fetch",storeText)(runtime.helpers.typedRpcAnswer,{makeBrowserPromiseRef:()=>String(next++)},global.self,fetchPeer);
      global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
      run=async goal=>{let count=0;await engine.prolog.forEach(goal,()=>count++);return count===1;};
    } else {
      host=scopedWorkerCoordinator(W);
      host.requestSwiWasmWorkerRpc=workbenchMethod("requestSwiWasmWorkerRpc","swiWasmRemoteWsUrl");
      await startToplevel(W);global.fetch=fetchPeer;
      run=async goal=>{
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,5000);const answer=replies()[n]||"";
        if(!/\[checked\],false\)/.test(answer))console.log(answer);
        return /\[checked\],false\)/.test(answer);
      };
    }
    const uri="'https://example.org'";
    check(await run("rpc("+uri+",X=ok,[timeout(-2),timeout(4),http_timeout(1),http_timeout(0)]),X==ok"),"independent limits use first occurrence; negative execution request becomes zero");
    check(requests.at(-1).searchParams.get("timeout")==="0"&&!requests.at(-1).searchParams.has("http_timeout"),"only execution limit reaches the destination query");
    check(await run("rpc('https://example.org/prefix/',X=ok,[http_timeout(1)]),X==ok"),"node URI deployment path is retained");
    check(requests.at(-1).pathname==="/prefix/call","HTTP request uses the prefixed call endpoint");
    check(await run("rpc("+uri+",X=ok,[http_timeout(0.001)]),X==ok"),"completed HTTP reply is not timed out during later browser scheduling");
    for(const phase of ["headers","body"]) {
      check(await run("catch((rpc("+uri+",fixture_"+phase+"(X),[http_timeout(0.03)]),fail),error(rpc_error(http_timeout),_),Caught=true),Caught==true,var(X),rpc("+uri+",Y=ok),Y==ok"),phase+" deadline reports common transport error and allows a following request");
      check(await run("promise("+uri+",fixture_"+phase+"(X),Ref,[template(v(X)),http_timeout(0.03)]),yield(Ref,error(error(rpc_error(http_timeout),_)),[timeout(2)]),var(X),catch((yield(Ref,_),fail),error(existence_error(promise,Ref),_),true)"),phase+" promise yields transport error answer, consumes its reference and preserves goal variables");
    }
    const before=requests.length;
    check(await run("catch((rpc("+uri+",true,[http_timeout(-1)]),fail),error(rpc_error(http_timeout),_),Caught=true),Caught==true,promise("+uri+",true,Ref,[http_timeout(0)]),yield(Ref,error(error(rpc_error(http_timeout),_)))"),"zero transport limit completes RPC and promise with common errors");
    check(requests.length===before,"zero transport limit starts no fetch");
    check(await run("findall(X,rpc("+uri+",fixture_pages(X),[limit(1),http_timeout(0.03)]),[a,b])"),"each page receives a fresh request deadline");
    check(await run("catch((rpc("+uri+",fixture_resource,[timeout(0.2),http_timeout(1)]),fail),error(resource_error(time),fixture),Caught=true),Caught==true,promise("+uri+",fixture_resource,Ref,[timeout(0.2),http_timeout(1)]),yield(Ref,error(error(resource_error(time),fixture)))"),"remote execution errors keep their original terms in RPC and promise answers");
  } finally {global.fetch=originalFetch;if(host)await host.stop();}
}
async function supervisorWaitContract(run,host,check) {
  check(await run("self(Self),Self!unrelated(kept),spawn(receive({stop->true}),U,[link(false)]),monitor(U,UR),assertz(user:wait_unrelated(U,UR)),supervisor_spawn([],Sup,[link(false)]),assertz(user:wait_sup(Sup)),supervisor_count_children(Sup,[specs-0,active-0,supervisors-0,workers-0])"),"successful supervisor reply uses common count format");
  const baseline=host.swiWasmActorMonitors.length;
  check(await run("user:wait_sup(Sup),\\+supervisor_count_children(Sup,wrong),receive({unrelated(kept)->true})"),"mismatched output consumes reply and fails without consuming unrelated messages");
  check(host.swiWasmActorMonitors.length===baseline,"success and mismatch withdraw only private monitors");
  check(await run("spawn(receive({'$sup'(_,_,_)->exit(probe_down)}),P,[link(false)]),catch((supervisor_count_children(P,_),fail),supervisor_down(probe_down),true)"),"termination during request raises supervisor_down");
  check(await run("spawn(receive({stop->true}),P,[link(false)]),assertz(user:wait_timeout_pid(P)),catch((supervisor_count_children(P,_),fail),supervisor_call_timeout(P,count_children),true),actors(Actors),memberchk(P,Actors),exit(P,kill)"),"ten-second timeout raises explicit error without cancelling target");
  check(host.swiWasmActorMonitors.length===baseline,"down and timeout leave unrelated monitors intact");
  check(await run("spawn(receive({'$sup'(From,Ref,_)->send(From,Ref-pair(X,X)),receive({stop->true})}),P,[link(false)]),supervisor_count_children(P,pair(A,B)),A==B,var(A),exit(P,kill)"),"fresh reply selection preserves nonground payload sharing");
  const send=host.sendSwiWasmActorMessage;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("'$sup'")||String(text).includes("$sup("))throw new Error("supervisor_send_original");return send.call(this,to,text,...rest);};
  try {
    check(await run("user:wait_sup(Sup),catch((supervisor_count_children(Sup,_),fail),E,(term_string(E,T),(sub_string(T,_,_,_,supervisor_send_original)->true;Message:=workerTestError(#E),Message==supervisor_send_original)))"),"send exception retains original error");
    check(host.swiWasmActorMonitors.length===baseline,"send exception withdraws private monitor");
  } finally {host.sendSwiWasmActorMessage=send;}
  check(await run("user:wait_sup(Sup),supervisor_count_children(Sup,[specs-0,active-0,supervisors-0,workers-0]),monitor(Sup,SR),supervisor_halt(Sup),receive({down(Sup,SR,_)->true}),user:wait_unrelated(U,UR),U!stop,receive({down(U,UR,true)->true})"),"supervisor remains usable and unrelated explicit monitor still delivers");
  check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,"request tests leave no actors or monitors");
}
async function supervisorHaltContract(run,host,check) {
  check(await run("self(Self),make_ref(Ref),make_ref(Mon),Self!down(Self,Mon,halt_abnormal),Self!(Ref-ok),get_time(Now),swi_wasm_actor_bridge:wasm_supervisor_halt_wait(Self,Ref,Mon,Now,pending),receive({down(Self,Mon,halt_abnormal)->true})"),"queued halt acknowledgement has precedence over an earlier abnormal down");
  check(await run("self(Self),make_ref(Ref),make_ref(Mon),Self!down(Self,Mon,true),get_time(Now),catch((swi_wasm_actor_bridge:wasm_supervisor_halt_wait(Self,Ref,Mon,Now,pending),fail),supervisor_down(true),true),get_time(After),After-Now<1"),"normal down preserves an expired deadline and reports missing acknowledgement");
  check(await run("self(Self),Self!reply(true),spawn(receive({stop->true}),U,[link(false)]),monitor(U,UR),supervisor_spawn([child(waiter,[start(receive({never->true})),link(false)])],Sup,[link(false)]),monitor(Sup,SR),supervisor_halt(Sup),receive({reply(true)->true}),receive({down(Sup,SR,true)->true}),U!stop,receive({down(U,UR,true)->true})"),"tagged halt stops detached child and preserves unrelated reply and monitors");
  check(await run("spawn(receive({'$sup'(_,_,stop)->exit(halt_probe_down)}),P,[link(false)]),monitor(P,Watch),catch((supervisor_halt(P),fail),supervisor_down(halt_probe_down),true),receive({down(P,Watch,halt_probe_down)->true})"),"halt reports observed termination while preserving explicit monitor");
  check(await run("spawn(receive({stop->true}),P,[link(false)]),monitor(P,Watch),catch((supervisor_halt(P),fail),supervisor_call_timeout(P,stop),true),actors(Actors),memberchk(P,Actors),P!stop,receive({down(P,Watch,true)->true})"),"halt timeout does not cancel target or consume its explicit monitor");
  const server="server(shutdown_probe,[initial_state(Parent),src_text("+JSON.stringify(shutdownProbeSource)+")])";
  check(await run("self(Parent),supervisor_spawn([child(probe,[start("+server+"),shutdown(infinity),link(false)])],Sup,[link(false)]),supervisor_which_children(Sup,[info(probe,P,_,_)]),monitor(P,Watch),monitor(Sup,SR),server_promise(P,work(10.2,halt_slow),Request),receive({entered(halt_slow)->true}),catch((supervisor_stop(Sup),fail),supervisor_call_timeout(Sup,stop),true),receive({Request-done(halt_slow)->true}),receive({down(P,Watch,true)->true}),receive({down(Sup,SR,true)->true})"),"stop alias timeout leaves infinity-policy shutdown running to completion");
  const send=host.sendSwiWasmActorMessage;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("$sup"))throw new Error("halt_send_original");return send.call(this,to,text,...rest);};
  try {
    check(await run("spawn(receive({stop->true}),P,[link(false)]),catch((supervisor_halt(P),fail),E,(term_string(E,T),(sub_string(T,_,_,_,halt_send_original)->true;M:=workerTestError(#E),M==halt_send_original))),P!stop"),"halt preserves original send exception");
    check(host.swiWasmActorMonitors.length===0,"halt send exception removes private monitor");
  } finally {host.sendSwiWasmActorMessage=send;}
  check(await run("self(Self),supervisor_spawn([],Sup,[link(false)]),monitor(Sup,Watch),send(Sup,'$sup_stop'(Self)),receive({reply(true)->true}),receive({down(Sup,Watch,true)->true})"),"legacy untagged stop request retains reply(true)");
  check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,"halt tests reclaim actors and private monitors");
}
function supervisorHaltInterruptProbe(host) {
  const probe=supervisorWaitInterruptProbe(host);
  return {...probe,goal:probe.goal.replace("supervisor_count_children(P,_)","supervisor_halt(P)")};
}
function remoteSynchronousInterruptProbe(host) {
  host.shutdownStopSeen=false;
  return {goal:"user:remote_sync_pid(P),toplevel_call_synch(P,true,_)",restore:()=>{}};
}
function synchronousWaitInterruptProbe(host) {
  const send=host.sendSwiWasmActorMessage;
  host.shutdownStopSeen=false;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("$call"))this.shutdownStopSeen=true;return send.call(this,to,text,...rest);};
  return {goal:"spawn(receive({stop->true}),P,[link(false)]),retractall(user:shutdown_wait_pid(_)),assertz(user:shutdown_wait_pid(P)),toplevel_call_synch(P,true,_)",restore:()=>host.sendSwiWasmActorMessage=send};
}
function supervisorWaitInterruptProbe(host) {
  const send=host.sendSwiWasmActorMessage;
  host.shutdownStopSeen=false;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("$sup"))this.shutdownStopSeen=true;return send.call(this,to,text,...rest);};
  return {goal:"spawn(receive({stop->true}),P,[link(false)]),retractall(user:shutdown_wait_pid(_)),assertz(user:shutdown_wait_pid(P)),supervisor_count_children(P,_)",restore:()=>host.sendSwiWasmActorMessage=send};
}
function shutdownInterruptProbe(host) {
  const send=host.sendSwiWasmActorMessage;
  host.shutdownStopSeen=false;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("$stop"))this.shutdownStopSeen=true;return send.call(this,to,text,...rest);};
  const goal="self(Parent),server_spawn(shutdown_probe,Parent,P,[src_text("+JSON.stringify(shutdownProbeSource)+")]),retractall(user:shutdown_wait_pid(_)),assertz(user:shutdown_wait_pid(P)),server_promise(P,work(5,interrupted),_),receive({entered(interrupted)->true}),swi_wasm_actor_bridge:wasm_shutdown_child(child(probe,P,child(probe,[start(server(shutdown_probe,[])),shutdown(infinity)])))";
  return {goal,restore:()=>host.sendSwiWasmActorMessage=send};
}
async function supervisorExhaustionContract(run,host,check) {
  check(await run("spawn(receive({stop->true}),U,[link(false)]),monitor(U,UR),assertz(user:exhaustion_unrelated(U,UR))"),"exhaustion fixture retains unrelated actor and monitor");
  const baseline=host.live().slice().sort();
  const server="server(shutdown_probe,[initial_state(Parent),src_text("+JSON.stringify(shutdownProbeSource)+")])";
  for(const strategy of ["one_for_one","one_for_all","rest_for_one"]) {
    for(const [policy,delay,reason] of [["1",0.05,"true"],["0.02",2,"shutdown"],["0",2,"shutdown"],["infinity",0.05,"true"],["brutal_kill",2,"kill"]]) {
      const created=host.created.length;
      const answers=reason==="true"?"receive({RA-done(a)->true}),receive({RC-done(c)->true}),":"";
      check(await run("self(Parent),supervisor_spawn([child(a,[start("+server+"),shutdown("+policy+"),link(false)]),child(b,[start(receive({stop->true})),link(false)]),child(c,[start("+server+"),shutdown("+policy+"),link(false)])],Sup,[strategy("+strategy+"),intensity(0),link(false)]),supervisor_which_children(Sup,[info(a,A,_,_),info(b,B,_,_),info(c,C,_,_)]),monitor(A,MA),monitor(C,MC),monitor(Sup,MS),server_promise(A,work("+delay+",a),RA),server_promise(C,work("+delay+",c),RC),receive({entered(a)->true}),receive({entered(c)->true}),exit(B,killed),receive({down(First,_,R1)->true}),receive({down(Second,_,R2)->true}),[First,Second]==[C,A],R1=="+reason+",R2=="+reason+",receive({down(Sup,MS,shutdown)->true}),"+answers+"true"),strategy+" exhausted budget stops detached children in reverse order with shutdown("+policy+")");
      check(await until(()=>JSON.stringify(host.live().slice().sort())===JSON.stringify(baseline)),"exhaustion leaves only unrelated actor");
      check(host.created.length===created+4&&host.swiWasmActorMonitors.length===1,"zero budget starts no replacements and preserves unrelated monitor");
    }
    const created=host.created.length;
    check(await run("self(Parent),supervisor_spawn([child(a,[start(receive({stop->true})),link(false)]),child(b,[start((self(Me),Parent!started(b,Me),receive({stop->true}))),link(false)]),child(c,[start(receive({stop->true})),link(false)])],Sup,[strategy("+strategy+"),intensity(1),period(3600),link(false)]),receive({started(b,B)->true}),monitor(Sup,MS),exit(B,killed),receive({started(b,NewB)->true}),NewB\\==B,supervisor_which_children(Sup,[info(a,_,_,_),info(b,NewB,_,_),info(c,_,_,_)]),exit(NewB,killed),receive({down(Sup,MS,shutdown)->true}),receive({started(b,_)->Extra=true},[timeout(0),on_timeout(Extra=false)]),Extra==false"),strategy+" permits one restart then cleans up on next failure");
    check(await until(()=>JSON.stringify(host.live().slice().sort())===JSON.stringify(baseline)),"exhaustion after allowed restart reclaims group");
    check(host.created.length===created+4+({one_for_one:1,one_for_all:3,rest_for_one:2})[strategy]&&host.swiWasmActorMonitors.length===1,"replacement count respects strategy and exhausted limit");
  }
  check(await run("get_time(Now),Old is Now-20,swi_wasm_actor_bridge:wasm_note_restart(1,5,[Old],[_]),\\+swi_wasm_actor_bridge:wasm_note_restart(1,5,[Now],_),\\+swi_wasm_actor_bridge:wasm_note_restart(0,5,[],_)"),"period pruning and restart threshold unchanged");
  check(await run("self(Parent),supervisor_spawn([child(a,[start(receive({stop->true})),link(false)]),child(b,[start(receive({stop->true})),link(false)]),child(c,[start("+server+"),link(false)])],Sup,[intensity(0),link(false)]),supervisor_which_children(Sup,[info(a,A,_,_),info(b,B,_,_),info(c,C,_,_)]),monitor(A,MA),monitor(C,MC),monitor(Sup,MS),assertz(user:exhaustion_fault(Sup,A,B,C,MA,MC,MS))"),"cleanup exception fixture started");
  const send=host.sendSwiWasmActorMessage;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(String(text).includes("$stop"))throw new Error("exhaustion_cleanup_error");return send.call(this,to,text,...rest);};
  try {
    check(await run("user:exhaustion_fault(Sup,A,B,C,MA,MC,MS),exit(B,killed),receive({down(A,MA,shutdown)->true}),receive({down(Sup,MS,shutdown)->true}),exit(C,kill),receive({down(C,MC,kill)->true})"),"cleanup exception preserves shutdown reason, attempts remaining children and preserves explicit monitor");
  } finally {host.sendSwiWasmActorMessage=send;}
  check(await run("user:exhaustion_unrelated(U,UR),U!stop,receive({down(U,UR,true)->true})"),"unrelated explicit monitor still delivers after exhaustion");
  check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,"exhaustion tests leave no actors or monitors");
}
async function supervisorShutdownContract(run,host,check) {
  const source=JSON.stringify(shutdownProbeSource);
  const server="server(shutdown_probe,[initial_state(Parent),src_text("+source+")])";
  // Real callback work starts before shutdown. The result's reason proves
  // cooperative completion versus forced termination without wall-clock tests.
  const cases=[
    ["grace",",shutdown(1)",0.05,"true",true],
    ["fraction",",shutdown(0.02)",2,"shutdown",false],
    ["zero",",shutdown(0)",2,"shutdown",false],
    ["infinite",",shutdown(infinity)",0.05,"true",true],
    ["brutal",",shutdown(brutal_kill)",2,"kill",false],
    ["default_worker","",0.05,"true",true],
    ["default_supervisor",",type(supervisor)",0.05,"true",true]
  ];
  for(const [tag,option,delay,reason,graceful] of cases) {
    const result=graceful?"receive({completed("+tag+")->true}),receive({Request-done("+tag+")->true})":
      "receive({completed("+tag+")->Unexpected=true},[timeout(0),on_timeout(Unexpected=false)]),Unexpected==false";
    check(await run("self(Parent),supervisor_spawn([child(probe,[start("+server+")"+option+",link(false)])],Sup),supervisor_which_children(Sup,[info(probe,P,_,_)]),monitor(P,Watch),monitor(P,Extra),server_promise(P,work("+delay+","+tag+"),Request),receive({entered("+tag+")->true}),supervisor_terminate_child(Sup,probe,ok),receive({down(P,Watch,"+reason+")->true}),receive({down(P,Extra,"+reason+")->true}),"+result+",supervisor_count_children(Sup,[specs-1,active-0,supervisors-0,workers-0]),monitor(Sup,SR),supervisor_halt(Sup),receive({down(Sup,SR,_)->true})"),tag+" shutdown preserves reason, reply format, stopped record and explicit monitors");
    check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,tag+" leaves no actors or monitors");
  }
  // Run the helper in the caller engine to inspect cleanup precisely: ordinary
  // messages, the public server reply and unrelated monitors must all survive.
  check(await run("self(Self),spawn(receive({never->true}),Other,[link(false)]),monitor(Other,OtherRef),server_spawn(shutdown_probe,Self,P,[src_text("+source+")]),monitor(P,Own),Self!reply(true),Self!unrelated(kept),server_promise(P,ping,Request),receive({Request-pong->true}),swi_wasm_actor_bridge:wasm_shutdown_child(child(probe,P,child(probe,[start(server(shutdown_probe,[])),shutdown(1)]))),receive({down(P,Own,true)->true}),receive({reply(true)->true}),receive({unrelated(kept)->true}),receive({down(_,_,_)->Leaked=true},[timeout(0),on_timeout(Leaked=false)]),Leaked==false,receive({_Tag-true->ReplyLeak=true},[timeout(0),on_timeout(ReplyLeak=false)]),ReplyLeak==false,findall(R,swi_wasm_actor_bridge:retiring_supervisor_shutdown(R),[]),exit(Other,kill),receive({down(Other,OtherRef,kill)->true})"),"private monitor/reply cleanup preserves ordinary messages and unrelated monitors");
  check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,"direct helper leaves no resources");
  check(await run("supervisor_spawn([child(a,[start(receive({never->true})),link(false)]),child(b,[start(receive({never->true})),link(false)]),child(c,[start(receive({never->true})),link(false)])],Sup),supervisor_which_children(Sup,[info(a,A,_,_),info(b,B,_,_),info(c,C,_,_)]),monitor(A,_),monitor(B,_),monitor(C,_),supervisor_halt(Sup),receive({down(First,_,shutdown)->true}),receive({down(Second,_,shutdown)->true}),receive({down(Third,_,shutdown)->true}),[First,Second,Third]==[C,B,A],monitor(Sup,SR),receive({down(Sup,SR,_)->true})"),"supervisor halt stops detached children in reverse start order");
  for(const strategy of ["one_for_all","rest_for_one"]) {
    const same=strategy==="rest_for_one"?"NA==A":"NA\\==A";
    check(await run("self(Parent),supervisor_spawn([child(a,[start("+server+"),shutdown(1)]),child(b,[start("+server+"),shutdown(1)]),child(c,[start("+server+"),shutdown(1)])],Sup,[strategy("+strategy+"),intensity(5)]),supervisor_which_children(Sup,[info(a,A,_,_),info(b,B,_,_),info(c,C,_,_)]),server_promise(A,work(0.05,a),RA),server_promise(C,work(0.05,c),RC),receive({entered(a)->true}),receive({entered(c)->true}),exit(B,killed),supervisor_which_children(Sup,[info(a,NA,_,_),info(b,NB,_,_),info(c,NC,_,_)]),"+same+",NB\\==B,NC\\==C,receive({RA-done(a)->true}),receive({RC-done(c)->true}),supervisor_count_children(Sup,[specs-3,active-3,supervisors-0,workers-3]),monitor(Sup,SR),supervisor_halt(Sup),receive({down(Sup,SR,_)->true})"),strategy+" waits for stopped servers before replacing them in start order");
    check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,strategy+" cleans its private shutdown monitors");
  }
  // A transport exception must unwind the temporary monitor; it does not
  // silently force a different lifecycle policy on the still-running child.
  const send=host.sendSwiWasmActorMessage;
  host.sendSwiWasmActorMessage=function(to,text,...rest){if(this.failStop&&String(text).includes("$stop"))throw new Error("shutdown_send_original");return send.call(this,to,text,...rest);};
  try {
    check(await run("self(Self),server_spawn(shutdown_probe,Self,P,[src_text("+source+")]),assertz(user:shutdown_probe_pid(P))"),"send failure fixture started");
    host.failStop=true;
    check(await run("user:shutdown_probe_pid(P),catch((swi_wasm_actor_bridge:wasm_shutdown_child(child(probe,P,child(probe,[start(server(shutdown_probe,[])),shutdown(1)]))),fail),E,(term_string(E,ErrorText),(sub_string(ErrorText,_,_,_,shutdown_send_original)->true;M:=workerTestError(#E),M==shutdown_send_original)))"),"shutdown send exception preserves the original error");
    host.failStop=false;
    check(host.swiWasmActorMonitors.length===0,"send exception withdraws temporary monitor");
    check(await run("user:shutdown_probe_pid(P),exit(P,kill)"),"send-failure fixture stopped explicitly");
  } finally {host.sendSwiWasmActorMessage=send;}
}

// ---------------------------------------------------------------- scenarios

function booleanLanguageCases() {
  const cases=[];
  for(const value of ['1','0','-1','1.0','"true"','"false"',"'TRUE'",'[t,r,u,e]','@(true)']) {
    const goals=[
      `spawn(true,_,[link(${value})])`, `spawn(true,_,[monitor(${value})])`,
      `toplevel_spawn(_,[session(${value})])`,
      `statechart_spawn(_,[src_text('<invalid/>'),trace(${value})])`,
      `rpc('https://invalid.example',true,[once(${value})])`,
      `promise('https://invalid.example',true,_,[once(${value})])`,
      `toplevel_call(42,true,[once(${value})])`,
      `toplevel_call(42,true,[once(false),once(${value})])`
    ];
    for(const goal of goals)cases.push({label:goal,
      goal:`catch((${goal},fail),error(Formal,_),(Formal=type_error(atom,_);Formal=domain_error(boolean,_)))`});
  }
  cases.push({label:'pending Boolean remains unbound',goal:'catch((toplevel_call(42,true,[once(B)]),fail),error(instantiation_error,_),true),var(B)'});
  return cases;
}

function uriLanguageCases() {
  const cases=[];
  // A URI is an atom or a string (a string object or a list of characters or
  // codes); anything else, including Host:Port, is type_error(atom_or_string,_).
  for(const value of ['42','1.5','foo(bar)','[http,t,p]','localhost:3053','localhost:P']) {
    for(const goal of [`rpc(${value},true,[src_uri('https://example.org/source')])`,
                        `promise(${value},true,_,[src_uri('https://example.org/source')])`,
                        `spawn(true,_,[node(${value})])`,
                        `spawn(true,_,[src_uri(${value})])`]) {
      cases.push({label:goal,goal:`catch((${goal},fail),error(type_error(atom_or_string,_),_),true),var(P)`});
    }
  }
  cases.push({label:'URI variable not bound',goal:'catch((rpc(U,true),fail),error(instantiation_error,_),true),var(U)'});
  cases.push({label:'canonical URI atom',goal:`swi_wasm_actor_bridge:browser_uri_atom('https://example.org/é?x=%2F',A),atom(A),A=='https://example.org/é?x=%2F'`});
  cases.push({label:'local node atom',goal:'swi_wasm_actor_bridge:browser_uri_atom(localhost,U),U==localhost'});
  cases.push({label:'URI as code list',goal:'swi_wasm_actor_bridge:browser_uri_atom([104,116,116,112],U),U==http'});
  cases.push({label:'URI as character list',goal:`swi_wasm_actor_bridge:browser_uri_atom([h,t,t,p],U),U==http`});
  cases.push({label:'URI as string object',goal:`atom_string('https://example.org',S),swi_wasm_actor_bridge:browser_uri_atom(S,U),U=='https://example.org'`});
  cases.push({label:'text URI spawn options are accepted',goal:`atom_string('https://example.org/p',S),swi_wasm_actor_bridge:validate_browser_spawn_options([src_uri(S),node([l,o,c,a,l,h,o,s,t])])`});
  return cases;
}


function portableTextCases() {
  return [
    ['literal Unicode and empty text', '"hé😀"==[h,é,\'😀\'],""==[],\\+string("abc"),"abc"==[a,b,c]'],
    ['native library constructors remain strings', `atom_string('hé😀',S),string(S),string_chars(S,"hé😀"),with_output_to(string(O),write("abc")),string(O),atom_string('[a,b,c]',O)`],
    ['default term reader follows language mode', `read_term_from_atom('"hé😀"',T,[]),T=="hé😀"`],
    ['DCG terminals are character lists', `phrase("hé😀",[h,é,'😀'])`],
    ['bridge and native modules retain string flags', `current_prolog_flag(user:double_quotes,chars),current_prolog_flag(swi_wasm_actor_bridge:double_quotes,string),use_module(library(option)),current_prolog_flag(option:double_quotes,string)`],
    ['canonical wire retains native strings, arrays and sharing', `atom_string('hé😀',S),swi_wasm_actor_bridge:wire_text(p(S,[a,b,c],V,V),W),swi_wasm_actor_bridge:wire_read(W,p(N,L,A,B)),string(N),N==S,L==[a,b,c],var(A),A==B`],
    ['materialised clauses retain native strings and character lists', `atom_string('native text',Native),assertz(user:portable_copied(Native)),swi_wasm_actor_bridge:collect_spawn_source([src_list([portable_materialized(Native,\"chars\")]),src_predicates([portable_copied/1]),src_text('portable_after("text").')],Source),assertz((user:portable_materialized_load :- setup_call_cleanup(open('/portable_materialized.pl',write,S),format(S,'~s',[Source]),close(S)),swi_wasm_actor_bridge:load_private_source('/portable_materialized.pl'))),portable_materialized_load,portable_materialized(N,C),string(N),N==Native,C==\"chars\",portable_copied(Copied),string(Copied),Copied==Native,portable_after("text"),current_prolog_flag(user:double_quotes,chars)`],
    ['transport rejects cycles and non-text blobs', `\\+ (C=f(C),swi_wasm_actor_bridge:transportable_term(C)),\\+setup_call_cleanup(open('/portable_blob',write,S),swi_wasm_actor_bridge:transportable_term(S),close(S))`],
    ['explicit remote source keeps its existing convention', `swi_wasm_actor_bridge:browser_materialized_source([node('http://example.org')],'p("native").',S),S=='p("native").'`],
    ['upgrade reader preserves typed strings and restores characters', `atom_string(native,N),swi_wasm_actor_bridge:collect_spawn_source([src_list([portable_upgrade(N,"chars")])],S),(current_predicate(user:wasm_load_upgrade_source/1)->M=user;M=swi_wasm_actor_bridge),M:wasm_load_upgrade_source(S),portable_upgrade(U,C),string(U),U==N,C=="chars",current_prolog_flag(user:double_quotes,chars),current_prolog_flag(swi_wasm_actor_bridge:double_quotes,string)`],
    ['text option boundary rejects codes and open text without binding', `catch((swi_wasm_actor_bridge:browser_native_text([97],_),fail),error(type_error(atom_or_string,_),_),true),catch((swi_wasm_actor_bridge:browser_native_text([a|Tail],_),fail),error(type_error(atom_or_string,_),_),true),var(Tail)`],
    ['URI atoms remain distinct from flexible source text', `swi_wasm_actor_bridge:browser_uri_atom('https://example.org/é',A),atom(A),swi_wasm_actor_bridge:validate_browser_spawn_options([src_text("p(a)."),src_uri('https://example.org/p'),node(localhost)])`]
  ];
}
// Exercise the actual main-engine lazy driver, not output captured in a
// temporary string stream (which hides user_output buffering).
async function mainOutputOrdering(W,check) {
  const events=[];
  const source=Function(runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0]).call({swiWasmBehaviourProlog:()=>behaviourSource});
  const engine=await require(path.join(ROOT,'web/swipl-bundle.js'))({
    arguments:['-q','--nosignals'],
    on_output:(text,stream)=>events.push({kind:'output',text,stream})
  });
  engine.FS.writeFile('/output_bridge.pl',source);
  engine.prolog.query("use_module('/output_bridge.pl')").once();
  let resume;
  global.self.swiWasmNoteDet=det=>events.push({kind:'det',det});
  global.self.swiWasmNoteException=text=>events.push({kind:'exception',text});
  global.self.swiWasmAwaitMore=()=>{events.push({kind:'wait'});return new Promise(r=>{resume=r;});};
  const outputs=()=>events.filter(e=>e.kind==='output').map(e=>e.text).join('');
  async function run(goal) {
    events.length=0;
    try {
      await engine.prolog.forEach('swi_wasm_actor_bridge:swi_wasm_drive(user:('+goal+'))',
        {},answer=>events.push({kind:'answer',answer}));
      events.push({kind:'complete'});
    } catch(e) {events.push({kind:'rejected',text:String(e)});}
  }
  for(const [goal,text] of [['write("abc")','[a,b,c]'],['write(atom)','atom'],
                            ["format(user_error,'stderr',[])",'stderr'],['writeln("abc")','[a,b,c]\n']]) {
    await run(goal);
    check(outputs()===text && events.findIndex(e=>e.kind==='output')<events.findIndex(e=>e.kind==='answer'),goal+' output precedes answer exactly once');
    check(events.some(e=>e.kind==='det'&&e.det==='true'),'deterministic answer remains final: '+goal);
  }
  await run('write(failed),fail');
  check(outputs()==='failed'&&!events.some(e=>e.kind==='answer')&&events.at(-1).kind==='complete','failure flushes trailing output before completion');
  await run('write(before_error),throw(test_error)');
  check(outputs()==='before_error'&&events.findIndex(e=>e.kind==='output')<events.findIndex(e=>e.kind==='exception')&&events.at(-1).kind==='rejected'&&events.at(-1).text.includes('test_error'),'exception flushes output before reporting the original error');
  events.length=0;
  const pending=engine.prolog.forEach('swi_wasm_actor_bridge:swi_wasm_drive(user:(member(X,[a,b]),write(X)))',{},answer=>events.push({kind:'answer',answer}));
  check(await until(()=>events.some(e=>e.kind==='wait')),'nondeterministic driver waits for explicit next');
  check(outputs()==='a'&&events.filter(e=>e.kind==='answer').length===1&&events.findIndex(e=>e.kind==='output')<events.findIndex(e=>e.kind==='answer'),'first page flushes only its own output before waiting');
  resume(true); await pending;
  check(outputs()==='ab'&&events.filter(e=>e.kind==='answer').length===2,'next page emits its own output without duplication');
  check(JSON.stringify(events.filter(e=>e.kind==='det').map(e=>e.det))===JSON.stringify(['false','true']),'lazy paging retains deterministic flags');
  await run('true');
  check(outputs()===''&&events.filter(e=>e.kind==='answer').length===1,'next query has no stale output');
}

async function portableMain(W,check) {
 const source=Function(runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0]).call({swiWasmBehaviourProlog:()=>behaviourSource});
 const engine=await require(path.join(ROOT,'web/swipl-bundle.js'))({arguments:['-q','--nosignals']});
 const original=global.fetch;global.fetch=async url=>{const r=await original(url);return {ok:r.ok,text:async()=>await r.text()+(String(url).endsWith('/shared_db.pl')?'\nportable_shared("hé😀").\n':'')}};
 await workbenchMethod('installSwiWasmSharedDatabase','swiWasmBehaviourProlog').call({swiWasmRpcProlog:()=>source},engine.prolog,engine);
 const run=async goal=>{let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;};
 for(const [label,goal] of portableTextCases())check(await run(goal),label);
 check(await run(`portable_shared("hé😀"),current_prolog_flag(wasm_shared_db:double_quotes,chars)`),'shared database uses language characters');
 engine.FS.writeFile('/portable_source.pl','portable_private("hé😀").\n');
 check(await run(`swi_wasm_actor_bridge:load_private_source('/portable_source.pl'),portable_private("hé😀")`),'supplied private source uses characters');
 check(await loadCompatibilityStatecharts(engine),'statechart modules loaded');
 check(await run(`statechart_wasm_model:load_datamodel('portable_chart("hé😀").'),statechart_wasm:portable_chart("hé😀"),current_prolog_flag(statechart_wasm_model:double_quotes,string)`),'datamodel uses characters while its native implementation remains strings');
 global.self.swiWasmActorInput=()=>Promise.resolve('"hé😀".');
 check(await run(`input("Prompt: ",A),A=="hé😀"`),'inline input reader returns language characters');
 check(await run(`swi_wasm_actor_bridge:swi_wasm_read_line_term('"hé😀".',A),A=="hé😀"`),'read shim uses the same characters');
}
async function portableWorker(W,check) {
 let nextPromptRef=8765432100;
 W.control.reply=m=>m.action==="make_ref"?{result:String(nextPromptRef++)}:{result:true};
 const original=global.fetch;global.fetch=async url=>{const r=await original(url);return {ok:r.ok,text:async()=>await r.text()+(String(url).endsWith('/shared_db.pl')?'\nportable_shared("hé😀").\n':'')}};
 await startToplevel(W,undefined,behaviourSource,'shell_toplevel');
 async function run(goal) {
  const n=W.sends.length;W.S.onmessage({data:{command:'toplevel_call',goal:goal+',PortableResult=passed',options:'[limit(1)]'}});
  await until(()=>W.sends.length>n||done(W).length>0,5000);if(done(W).length)throw new Error(JSON.stringify(done(W)));const replies=messages(W);const reply=replies[n]||'';if(!(/^success\(/.test(reply)&&reply.includes('passed')))console.log('  diagnostic '+reply+' '+JSON.stringify(W.posted.slice(-3)));return /^success\(/.test(reply)&&reply.includes('passed');
 }
 for(const [label,goal] of portableTextCases())check(await run(goal),label);
 check(await run(`portable_shared("hé😀"),current_prolog_flag(wasm_shared_db:double_quotes,chars)`),'shared database uses language characters');
 const n=W.sends.length;W.S.onmessage({data:{command:'toplevel_call',goal:'read(T),T=="hé😀",PortableResult=passed',options:'[limit(1)]'}});
 check(await until(()=>W.posted.some(m=>m.type==='request'&&m.action==='send'&&m.message.includes('prompt(')&&m.message.includes('\"|:\"'))),'read/1 requests terminal input');
 const promptWire=W.posted.find(m=>m.type==='request'&&m.action==='send'&&m.message.includes('prompt(')&&m.message.includes('\"|:\"'));
 const promptMatch=/,\s*([0-9]+),/.exec(promptWire.message);
 if(!promptMatch)throw new Error('unexpected prompt wire '+promptWire.message);
 const promptRef=promptMatch[1];
 W.S.onmessage({data:{command:'toplevel_respond',prompt_ref:promptRef,input:'"hé😀".'}});
 const replies=await nSends(W,n+2);check(replies.some((r,i)=>i>=n&&/^success\(/.test(r)&&r.includes('passed')),'shell input command parses characters independently of the wire decoder');
}

async function portableGuardWorker(W,check) {
 await startToplevel(W,undefined,behaviourSource,'shell_toplevel');
 async function run(goal) {
  const n=W.sends.length;
  W.S.onmessage({data:{command:'toplevel_call',goal,options:'[limit(1),once(true)]'}});
  if(!await until(()=>W.sends.length>n||done(W).length>0,5000))throw new Error('missing portable answer');
  if(done(W).length)throw new Error(JSON.stringify(done(W)));
  return messages(W)[n]||'';
 }
 for(const goal of ["A='.'(a,[])","A='[]'","A=f()","A=nested([ok,'.'(a,[])])"]) {
  const error=await run(goal);check(/^error\(/.test(error)&&error.includes('representation_error(portable_term)'),goal+' rejected as portable_term: '+error);
  check(/^success\(/.test(await run('A=[a],A==[a]')),'worker remains usable after rejection');
 }
 check(/^success\(/.test(await run("swi_wasm_actor_bridge:wire_texts([pair(X,X,Y),X,Y],[T,A,B]),A\\==B,var(X),var(Y),X\\==Y")),'wire guard preserves sharing and distinct variables');
}
async function portableGuardMain(W,check) {
 const source=Function(runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0]).call({swiWasmBehaviourProlog:()=>behaviourSource});
 const engine=await require(path.join(ROOT,'web/swipl-bundle.js'))({arguments:['-q','--nosignals']});
 await workbenchMethod('installSwiWasmSharedDatabase','swiWasmBehaviourProlog').call({swiWasmRpcProlog:()=>source},engine.prolog,engine);
 async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
 for(const goal of ["A='.'(a,[])","A='[]'","A=f()","A=nested([ok,'.'(a,[])])"]) {
  const quoted=JSON.stringify(goal);
  check(await run('catch(swi_wasm_actor_bridge:session_solution('+quoted+',0,_),E,true),nonvar(E),E=error(representation_error(portable_term),_)'),goal+' rejected before JSON binding conversion');
 }
 check(await run('swi_wasm_actor_bridge:session_solution("A=[a],B=[],C=pair(X,X,Y)",0,_)'),'main bindings accept ordinary lists and variables');
 check(await run("catch(swi_wasm_actor_bridge:wire_text('.'(a,[]),_),E,true),nonvar(E),E=error(representation_error(portable_term),_)"),'main canonical wire guard restored');
}

async function portableGuardLegacyMain(W,check) {
 const source=Function(runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0]).call({swiWasmBehaviourProlog:()=>behaviourSource});
 const engine=await require(path.join(ROOT,'web/swipl-bundle.js'))({arguments:['-q','--nosignals']});
 await workbenchMethod('installSwiWasmSharedDatabase','swiWasmBehaviourProlog').call({swiWasmRpcProlog:()=>source},engine.prolog,engine);
 global.self.swiWasmNoteDet=()=>{};global.self.swiWasmNoteException=()=>{};global.self.swiWasmAwaitMore=()=>Promise.resolve(true);
 const host={swiWasmProlog:engine.prolog,prologQuotedText:workbenchMethod('prologQuotedText','toplevelSpawnOptionsText')};
 const drive=workbenchMethod('driveSwiWasmMainQuery','makeBrowserPromiseRef');
 async function run(goal){const rows=[];let error;try{await drive.call(host,goal,r=>rows.push(r));}catch(e){error=String(e);}return {rows,error};}
 for(const goal of ["A='.'(a,[])","A='[]'","A=f()","A=nested([ok,'.'(a,[])])","throw(error(test('.'(a,[])),_))"]) {
  const r=await run(goal);check(r.rows.length===0&&/portable_term/.test(r.error), 'legacy driver rejects before callback: '+goal);
  const next=await run('A=[a],B=[],Pair=pair(X,X,Y),X\\==Y');check(!next.error&&next.rows.length===1,'legacy driver recovers with valid lists/sharing');
 }
 let r=await run("_='.'(a,[]),T=ok");check(!r.error&&r.rows.length===1,'local anonymous values do not cross the binding boundary');
 r=await run("(A=ok;A='.'(a,[]))");check(r.rows.length===1&&r.rows[0].A==='ok'&&/portable_term/.test(r.error),'legacy paging rejects a later nonportable binding');
}

const scenarios = {
  async early_request_rejection(W,check) {
    const unhandled=[];
    const observe=error=>unhandled.push(error);
    process.on('unhandledRejection',observe);
    try {
      W.control.request=m=>W.S.onmessage({data:{command:'reply',id:m.id,ok:false,error:'original_request_error'}});
      const pending=W.S.actorMakeRef();
      await sleep(0); // Prolog can yield a heartbeat before entering actor_await/2.
      check(unhandled.length===0,'coordinator rejection is owned before Prolog begins awaiting');
      let error;
      try {await W.S.actorAwait(pending);}catch(e){error=e;}
      check(error&&error.message==='original_request_error','delayed await still receives the original rejection');
    } finally {process.off('unhandledRejection',observe);}
  },
  async sleep_validation_main(W,check) {
    const source=Function(runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0]).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,'web/swipl-bundle.js'))({arguments:['-q','--nosignals']});
    await workbenchMethod('installSwiWasmSharedDatabase','swiWasmBehaviourProlog').call({swiWasmRpcProlog:()=>source},engine.prolog,engine);
    for(const [goal,error] of [['sleep(a)','type_error(number,a)'],['sleep(_)','instantiation_error'],['sleep(-1)','domain_error(not_less_than_zero,-1)']]) {
      let count=0;
      await engine.prolog.forEach('catch(('+goal+'),E,true),nonvar(E),E=error('+error+',_)',()=>count++);
      check(count===1,'Prolog validation before JavaScript: '+goal);
    }
    let count=0;
    await engine.prolog.forEach('sleep(0),sleep(0.001)',()=>count++);
    check(count===1,'zero and fractional waits still yield successfully');
  },
  compatibility_output_ordering: mainOutputOrdering,
  portable_term_guards_worker: portableGuardWorker,
  portable_term_guards_main: portableGuardMain,
  portable_term_guards_legacy_main: portableGuardLegacyMain,
  portable_text_worker: portableWorker,
  portable_text_main: portableMain,
  async uri_input_contract(W, check) {
    await startToplevel(W);
    for(const c of uriLanguageCases()) {
      const n=W.sends.length;
      deliver(W,"'$call'(("+c.goal+"->R=checked;R=wrong),[template(R)])");
      const messages=await nSends(W,n+1);
      check(/\[checked\],false\)/.test(messages[n]||""),c.label+": "+messages[n]);
    }
    check(!W.posted.some(m=>m.type==="request"&&["rpc","src_uri"].includes(m.action)),"invalid destinations trigger neither source fetch nor RPC");
    W.control.reply=m=>({result:m.action==="rpc"?(m.template.includes("-")?"success([-(ok,ok)],false)":"success([v(ok)],false)"):true});
    const n=W.sends.length;
    deliver(W,`'$call'((rpc('https://example.org',X=ok),promise('http://localhost:3053',Y=ok,Ref,[template(Y-Y)]),yield(Ref,A),A==success([ok-ok],false),var(Y)),[template(X)])`);
    const messages=await nSends(W,n+1);
    check(/\[ok\],false\)/.test(messages[n]||""),"URI atom RPC/promise retain answers and caller independence");
    const requests=W.posted.filter(m=>m.type==="request"&&m.action==="rpc");
    check(requests.length===2&&requests[0].node==="'https://example.org'"&&requests[1].node==="'http://localhost:3053'","Worker sends canonical atom spellings: "+JSON.stringify(requests.map(m=>m.node)));
  },
  async compatibility_uri_input_contract(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/uri_inputs.pl",source);
    check(!!engine.prolog.query("use_module('/uri_inputs.pl')").once(),"main URI engine loaded");
    const calls=compatibilityClientHarness();
    for(const c of uriLanguageCases()) {let n=0;await engine.prolog.forEach(c.goal,()=>n++);check(n===1,c.label);}
    check(calls.rpc.length===0&&calls.source.length===0&&calls.promise.length===0&&calls.wait===0,"invalid destinations trigger no transport operation");
    const bases=[];global.self.swiResolveRpcBase=uri=>{bases.push(uri);return String(uri);};
    let n=0;await engine.prolog.forEach(`rpc('https://example.org',X=ok),promise('http://localhost:3053',Y=ok,Ref,[template(Y-Y)]),yield(Ref,A),A==success([ok-ok],false),var(Y)`,()=>n++);
    check(n===1&&bases.join("|")==="https://example.org|http://localhost:3053","main receives canonical atom text and preserves promise independence");
  },
  async strict_boolean_options(W, check) {
    await startToplevel(W);
    for(const c of booleanLanguageCases()) {
      const n=W.sends.length;
      deliver(W,"'$call'(("+c.goal+"->R=checked;R=wrong),[template(R)])");
      const messages=await nSends(W,n+1);
      check(/\[checked\],false\)/.test(messages[n]||""),c.label+": "+messages[n]);
    }
    check(!W.posted.some(m=>m.type==="request"&&["rpc","src_uri","spawn"].includes(m.action)),"rejection precedes fetch, request and child creation");
  },
  async compatibility_strict_boolean_options(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/boolean_options.pl",source);
    check(!!engine.prolog.query("use_module('/boolean_options.pl')").once(),"main Boolean engine loaded");
    const calls=spawnOptionMainHarness();
    for(const c of booleanLanguageCases()) {
      let count=0;await engine.prolog.forEach(c.goal,()=>count++);
      check(count===1,c.label);
    }
    check(calls.length===0,"rejection precedes all coordinator operations");
  },
  async behaviour_warning_server_startup(W, check) {
    const source=":- swi_wasm_actor_bridge:behaviour_source_boundary(begin).\n"+behaviourSource+
      "\n:- swi_wasm_actor_bridge:behaviour_source_boundary(end).\ncallback(_,S,ok,S).\n";
    W.S.onmessage({data:{command:"start",pid:PID,behaviourSource,source,goal:"wasm_server_loop(user:callback,[])"}});
    check(await until(()=>W.posted.some(m=>m.type==="started")),"server worker starts with internal behavior source");
    deliver(W,"'$stop'("+CLIENT+"@localhost)");
    check(await until(()=>done(W).length===1),"server stops normally");
    check(messages(W).includes("reply(true)"),"server behavior remains callable");
    check(!JSON.stringify(W.posted.filter(m=>m.type==="output")).includes("overrides weak import"),"actual startup loader is quiet for runtime definitions");
  },
  async behaviour_warning_supervisor_startup(W, check) {
    const source=":- swi_wasm_actor_bridge:behaviour_source_boundary(begin).\n"+behaviourSource+
      "\n:- swi_wasm_actor_bridge:behaviour_source_boundary(end).\n";
    W.S.onmessage({data:{command:"start",pid:PID,behaviourSource,source,goal:"wasm_supervisor_init("+CLIENT+"@localhost,[],sup(one_for_one,1,5,[],[]))"}});
    check(await until(()=>W.sends.some(m=>m.message.includes("supervisor_ready"))),"supervisor reports readiness");
    deliver(W,"'$sup_stop'("+CLIENT+"@localhost)");
    check(await until(()=>done(W).length===1),"supervisor stops normally");
    check(messages(W).includes("reply(true)"),"supervisor behavior remains callable");
    check(!JSON.stringify(W.posted.filter(m=>m.type==="output")).includes("overrides weak import"),"actual supervisor startup loader is quiet for runtime definitions");
  },
  async behaviour_source_warnings(W, check) {
    await startToplevel(W);
    async function run(goal){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);const ok=/\[checked\],false\)/.test(m[n]||"");if(!ok)console.log("warning probe reply: "+m[n]);return ok;}
    await behaviourWarningContract(run,check,":- swi_wasm_actor_bridge:behaviour_source_boundary(begin).\n"+behaviourSource+"\n:- swi_wasm_actor_bridge:behaviour_source_boundary(end).");
  },
  async compatibility_behaviour_source_warnings(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_behaviour_warnings.pl",source);
    check(!!engine.prolog.query("use_module('/compat_behaviour_warnings.pl')").once(),"main source loader engine loaded");
    global.self.swiWasmBehaviourSource=()=>behaviourSource;
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    await behaviourWarningContract(run,check);
  },
  async directive_failure_worker_bridge(W, check) {
    await startToplevel(W);
    async function run(goal){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);const ok=/\[checked\],false\)/.test(m[n]||"");if(!ok)console.log("directive probe reply: "+m[n]);return ok;}
    await directiveFailureContract(run,check);
  },
  async directive_failure_main_bridge(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/directive_main_bridge.pl",source);
    check(!!engine.prolog.query("use_module('/directive_main_bridge.pl')").once(),"main bridge loaded");
    global.self.swiWasmBehaviourSource=()=>behaviourSource;
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    await directiveFailureContract(run,check);
  },
  async syntax_failure_worker_startup(W, check) {
    W.S.onmessage({data:{command:"start",pid:PID,behaviourSource,source:"colour(red).\ncolour(blue.\n",goal:"true"}});
    check(await until(()=>W.posted.some(m=>m.type==="error"||m.type==="ready"),20000),"partial load finishes");
    const e=W.posted.find(m=>m.type==="error");
    check(!!e&&/syntax_error.*file\(.*?,2,/.test(e.error),"the actor reports the source line: "+(e&&e.error));
    check(!W.posted.some(m=>m.type==="ready"||m.type==="spawned"),"a partial program never starts");
  },
  async directive_failure_worker_startup(W, check) {
    W.S.onmessage({data:{command:"start",pid:PID,behaviourSource,source:"directive_startup_fact(1).\n:- fail.\n",goal:"true"}});
    check(await until(()=>W.posted.some(m=>m.type==="error"),20000),"failing directive in spawn source reports a startup error");
    const e=W.posted.find(m=>m.type==="error");
    check(!!e&&e.error==="web_prolog_exception:error(directive_failed(fail),_)","the parent receives the term as marked text: "+(e&&e.error));
    check(!W.posted.some(m=>m.type==="ready"||m.type==="spawned"),"the actor is never reported ready");
  },
  async directive_success_worker_startup(W, check) {
    W.S.onmessage({data:{command:"start",pid:PID,behaviourSource,source:":- dynamic directive_ok/1.\n:- true.\n",goal:"true"}});
    check(await until(()=>W.posted.some(m=>m.type==="ready"),20000),"succeeding directives still start the actor");
    check(!W.posted.some(m=>m.type==="error"),"no startup error");
  },
  async supervisor_shutdown_worker(W,check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);
      async function run(goal){
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,20000);const m=replies()[n]||"";
        if(/^error\(/.test(m))throw new Error(m);
        const ok=/\[checked\],false\)/.test(m);if(!ok)console.log("shutdown reply: "+m);return ok;
      }
      await supervisorShutdownContract(run,host,check);
      await supervisorExhaustionContract(run,host,check);
      const probe=shutdownInterruptProbe(host);
      try {
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+probe.goal+"),[])");
        check(await until(()=>host.shutdownStopSeen&&host.swiWasmActorMonitors.length===1),"worker shutdown wait is suspended with one private monitor");
        abort(W);await until(()=>replies().length>n);
        check(/^abort\(/.test(replies()[n]||"")&&host.swiWasmActorMonitors.length===0,"worker interruption withdraws the shutdown monitor");
        check(await run("receive({never->true},[timeout(0)]),findall(R,swi_wasm_actor_bridge:retiring_supervisor_shutdown(R),[]),user:shutdown_wait_pid(P),exit(P,kill)"),"worker interruption drains private reply filters and leaves engine usable");
      } finally {probe.restore();}
    } finally {await host.stop();}
  },
  async asynchronous_answers_worker(W,check) {
    const host=scopedWorkerCoordinator(W);host.testOwner=PID;
    try {
      await startToplevel(W);
      async function run(goal){
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,20000);const m=replies()[n]||"";
        if(/^error\(/.test(m))throw new Error(m);
        const ok=/\[checked\],false\)/.test(m);if(!ok)console.log("shutdown reply: "+m);return ok;
      }
      await asynchronousAnswerContract(run,host,check);
    } finally {await host.stop();}
  },
  async asynchronous_answers_main(W,check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const dummy={S:{onmessage:()=>{}},control:{}};
    const host=scopedWorkerCoordinator(dummy,"main");host.testOwner="main";
    try {
      const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
      engine.FS.writeFile("/compat_shutdown.pl",source);engine.prolog.query("use_module('/compat_shutdown.pl')").once();
      host.swiWasmActorMainMailbox=[];host.swiWasmActorMainWaiters=[];
      host.deliverSwiWasmMainActorMessage=workbenchMethod("deliverSwiWasmMainActorMessage","deliverSwiWasmRemoteResult");
      host.receiveSwiWasmActorMessage=workbenchMethod("receiveSwiWasmActorMessage","cancelSwiWasmMainActorWaiters");
      dummy.S.onmessage=({data})=>{if(data.command==="deliver")host.deliverSwiWasmMainActorMessage(data.message);};
      host.swiWasmStatechartOwnsActorTraffic=()=>false;
      workbenchMethod("installSwiWasmActorBridge","randomSwiIdentity").call(host);
      global.self.swiWasmBehaviourSource=()=>behaviourSource;
      global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
      global.self.workerTestError=e=>e.message;
      async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
      await asynchronousAnswerContract(run,host,check);
    } finally {await host.stop();}
  },
  async remote_synchronous_worker(W,check) {
    const host=scopedWorkerCoordinator(W);host.testOwner=PID;let peer;
    try {
      await startToplevel(W);
      async function run(goal){
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,20000);const m=replies()[n]||"";
        if(/^error\(/.test(m))throw new Error(m);
        const ok=/\[checked\],false\)/.test(m);if(!ok)console.log("shutdown reply: "+m);return ok;
      }
      peer=await remoteSynchronousContract(run,host,check);
      check(W.posted.filter(m=>m.action==="synchronous_send").every(m=>!m.to.startsWith("@(")),"Worker synchronous sends normalize canonical pid notation before coordination");
      for(const makeProbe of [remoteSynchronousInterruptProbe]) {
      host.swiWasmQueryPending=true;
      const probe=makeProbe(host);
      try {
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+probe.goal+"),[])");
        check(await until(()=>host.shutdownStopSeen&&host.swiWasmActorMonitors.length===1),"worker supervisor request wait is suspended with one private monitor");
        abort(W);await until(()=>replies().length>n);
        check(/^abort\(/.test(replies()[n]||"")&&host.swiWasmActorMonitors.length===0,"worker interruption withdraws the supervisor request monitor");
        check(await run("receive({never->true},[timeout(0)]),findall(R,swi_wasm_actor_bridge:retiring_server_monitor(R),[]),user:remote_sync_pid(P),toplevel_halt(P)"),"worker interruption drains private reply filters and leaves engine usable");
      } finally {probe.restore();}
      }
    } finally {if(peer)peer.restore();await host.stop();}
  },
  async supervisor_request_wait_worker(W,check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);
      async function run(goal){
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,20000);const m=replies()[n]||"";
        if(/^error\(/.test(m))throw new Error(m);
        const ok=/\[checked\],false\)/.test(m);if(!ok)console.log("shutdown reply: "+m);return ok;
      }
      await synchronousToplevelContract(run,host,check);
      await supervisorWaitContract(run,host,check);
      await supervisorHaltContract(run,host,check);
      for(const makeProbe of [supervisorWaitInterruptProbe,supervisorHaltInterruptProbe,synchronousWaitInterruptProbe]) {
      host.swiWasmQueryPending=true;
      const probe=makeProbe(host);
      try {
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+probe.goal+"),[])");
        check(await until(()=>host.shutdownStopSeen&&host.swiWasmActorMonitors.length===1),"worker supervisor request wait is suspended with one private monitor");
        abort(W);await until(()=>replies().length>n);
        check(/^abort\(/.test(replies()[n]||"")&&host.swiWasmActorMonitors.length===0,"worker interruption withdraws the supervisor request monitor");
        check(await run("receive({never->true},[timeout(0)]),findall(R,swi_wasm_actor_bridge:retiring_server_monitor(R),[]),user:shutdown_wait_pid(P),exit(P,kill)"),"worker interruption drains private reply filters and leaves engine usable");
      } finally {probe.restore();}
      }
    } finally {await host.stop();}
  },
  async named_creation_worker(W,check) {
    const host=scopedWorkerCoordinator(W);host.swiWasmBehaviourProlog=()=>startupFaultSource;
    try {
      await startToplevel(W,undefined,startupFaultSource);
      async function run(goal){
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,20000);const m=replies()[n]||"";
        if(/^error\(/.test(m))throw new Error(m);
        const ok=/\[checked\],false\)/.test(m);if(!ok)console.log("named reply: "+m);return ok;
      }
      await namedCreationContract(run,host,check);
      await remoteNamedCreationContract(run,host,check,host.swiWasmActorWorkers.main?"main":PID);
      await remoteAliasCleanupContract(run,host,check);
      await remoteSpawnMonitorContract(run,host,check);
    } finally {await host.stop();}
  },
  async compatibility_named_creation(W,check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>startupFaultSource});
    const dummy={S:{onmessage:()=>{}},control:{}};
    const host=scopedWorkerCoordinator(dummy,"main");host.swiWasmBehaviourProlog=()=>startupFaultSource;
    try {
      const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
      engine.FS.writeFile("/compat_named.pl",source);engine.prolog.query("use_module('/compat_named.pl')").once();
      check(await loadCompatibilityStatecharts(engine),"main statechart modules loaded");
      host.swiWasmActorMainMailbox=[];host.swiWasmActorMainWaiters=[];
      host.deliverSwiWasmMainActorMessage=workbenchMethod("deliverSwiWasmMainActorMessage","deliverSwiWasmRemoteResult");
      host.receiveSwiWasmActorMessage=workbenchMethod("receiveSwiWasmActorMessage","cancelSwiWasmMainActorWaiters");
      dummy.S.onmessage=({data})=>{if(data.command==="deliver")host.deliverSwiWasmMainActorMessage(data.message);};
      host.swiWasmStatechartOwnsActorTraffic=()=>false;
      workbenchMethod("installSwiWasmActorBridge","randomSwiIdentity").call(host);
      global.self.swiWasmBehaviourSource=()=>startupFaultSource;
      global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
      async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
      await namedCreationContract(run,host,check,true);
      await remoteNamedCreationContract(run,host,check,"main");
      await remoteAliasCleanupContract(run,host,check);
      await remoteSpawnMonitorContract(run,host,check,true);
    } finally {await host.stop();}
  },
  async named_creation_reservations(W,check) {
    const host=scopedWorkerCoordinator(W);
    try {
      const a=host.reserveSwiWasmWorkerActorPid(),b=host.reserveSwiWasmWorkerActorPid();
      host.swiWasmActorWorkers[a]={worker:{terminate(){}},ready:true,done:false};host.swiWasmActorWorkers[b]={worker:{terminate(){}},ready:true,done:false};
      check(host.reserveSwiWasmName(PID,"owner","held")==="reserved"&&host.whereisSwiWasmActorName("actor","held")==="undefined","pending reservation is hidden from lookup");
      check(host.reserveSwiWasmName(a,"competitor","held")==="collision"&&!host.registerSwiWasmActorName("actor","held",b),"competing creation and explicit registration cannot steal a reservation");
      check(!host.unregisterSwiWasmActorName("actor","held"),"unregister does not remove pending reservation");
      host.releaseSwiWasmName(a,"owner","held");host.releaseSwiWasmName(PID,"wrong","held");
      check(host.publishSwiWasmName(a,"owner","held",a)==="missing"&&host.publishSwiWasmName(PID,"wrong","held",a)==="missing","publication requires matching owner and token");
      check(host.registerSwiWasmActorName("service","held",b),"service namespace remains independent of actor reservation");
      check(host.publishSwiWasmName(PID,"owner","held",a)==="published"&&host.whereisSwiWasmActorName("actor","held")==="undefined","approval remains hidden until Prolog confirms commit");
      check(!host.registerSwiWasmActorName("actor","other",a)&&!host.commitSwiWasmName(a,"owner","held"),"another registration or owner cannot invalidate an approved creation");
      check(host.publishSwiWasmName(PID,"owner","held",a)==="published"&&host.commitSwiWasmName(PID,"owner","held")&&host.whereisSwiWasmActorName("actor","held")===a+"@localhost","owner publishes the intended pid");
      host.releaseSwiWasmName(PID,"owner","held");
      check(host.whereisSwiWasmActorName("actor","held")===a+"@localhost","late cleanup cannot erase a committed binding");
      check(host.reserveSwiWasmName(PID,"second","other")==="reserved"&&host.publishSwiWasmName(PID,"second","other",a)==="collision","one actor name per pid is preserved");host.releaseSwiWasmName(PID,"second","other");
      check(host.reserveSwiWasmName(PID,"early","early")==="reserved","early termination fixture reserved");host.swiWasmActorWorkers[b].done=true;
      check(host.publishSwiWasmName(PID,"early","early",b)==="published"&&host.commitSwiWasmName(PID,"early","early")&&host.whereisSwiWasmActorName("actor","early")==="undefined","early termination commits without publishing a stale name");
      host.reserveSwiWasmName(PID,"late","late");host.releaseSwiWasmNamesForOwner(PID);
      check(host.reserveSwiWasmName(a,"reuse","late")==="reserved","owner teardown releases only its pending reservations");host.releaseSwiWasmName(a,"reuse","late");
      check(Object.keys(host.swiWasmNameReservations).length===0&&Object.keys(host.swiWasmStartups).length===0,"all reservation journals reclaimed");
    } finally {await host.stop();}
  },
  async supervisor_startup_reservation_cleanup(W,check) {
    const host=scopedWorkerCoordinator(W),OriginalWorker=global.Worker;
    let constructions=0;
    global.Worker=class {constructor(){constructions++;throw new Error("constructor_original");}};
    try {
      host.openSwiWasmStartup(PID,"construction");
      const pid=host.reserveSwiWasmWorkerActorPid(PID);
      let original;
      try {host.spawnSwiWasmWorkerActor("true","",pid,"","actor",{parentPid:PID,linked:false});} catch(e){original=e;}
      check(original&&original.message==="constructor_original","Worker constructor failure retains original error");
      check(!host.swiWasmActorWorkers[pid],"constructor failed before actor entry existed");
      host.finishSwiWasmStartup(PID,"construction",false);
      check(host.swiWasmReservedWorkerActorPids[pid]===false&&Object.keys(host.swiWasmStartups).length===0,"rollback retires reservation even without an actor record");
      const count=constructions;let late;
      try {host.spawnSwiWasmWorkerActor("true","",pid,"","actor",{parentPid:PID,linked:false});} catch(e){late=e;}
      check(late&&late.message==="supervisor startup rolled back"&&constructions===count,"late startup cannot construct a Worker from the retired reservation");
      check(host.finishSwiWasmStartup(PID,"construction",false)===true,"repeated rollback is harmless");
    } finally {global.Worker=OriginalWorker;await host.stop();}
  },
  async supervisor_startup_cleanup(W,check) {
    const host=scopedWorkerCoordinator(W);
    host.swiWasmBehaviourProlog=()=>startupFaultSource;
    if(process.env.STARTUP_DEBUG)host.log=(...args)=>console.log("STARTUP",...args);
    try {
      await startToplevel(W,undefined,startupFaultSource);
      async function run(goal) {
        const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
        deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
        await until(()=>replies().length>n,20000);
        const m=replies(),ok=/\[checked\],false\)/.test(m[n]||"");
        if(!ok)console.log("startup reply: "+m[n]);return ok;
      }
      await supervisorStartupContract(run,host,check);
      await supervisorRestartContract(run,host,check);
    } finally {await host.stop();}
  },
  async compatibility_supervisor_startup_cleanup(W,check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>startupFaultSource});
    const dummy={S:{onmessage:()=>{}},control:{}};
    const host=scopedWorkerCoordinator(dummy,"main");host.swiWasmBehaviourProlog=()=>startupFaultSource;
    try {
      const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
      engine.FS.writeFile("/compat_startup.pl",source);
      check(!!engine.prolog.query("use_module('/compat_startup.pl')").once(),"main runtime loaded");
      host.swiWasmActorMainMailbox=[];host.swiWasmActorMainWaiters=[];
      host.deliverSwiWasmMainActorMessage=workbenchMethod("deliverSwiWasmMainActorMessage","deliverSwiWasmRemoteResult");
      host.receiveSwiWasmActorMessage=workbenchMethod("receiveSwiWasmActorMessage","cancelSwiWasmMainActorWaiters");
      dummy.S.onmessage=({data})=>{if(data.command==="deliver")host.deliverSwiWasmMainActorMessage(data.message);};
      host.swiWasmStatechartOwnsActorTraffic=()=>false;
      const bridge=workbenchMethod("installSwiWasmActorBridge","randomSwiIdentity");bridge.call(host);
      global.self.swiWasmBehaviourSource=()=>startupFaultSource;
      global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
      async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
      await supervisorStartupContract(run,host,check);
      await supervisorRestartContract(run,host,check);
    } finally {await host.stop();}
  },
  async promise_context_worker(W, check) {
    const host=scopedWorkerCoordinator(W);
    host.requestSwiWasmWorkerRpc=message=>new Promise(resolve=>setTimeout(()=>resolve("success([v(ok)],false)."),String(message.goal).includes("pending")?100:0));
    try {
      await startToplevel(W,undefined,behaviourSource,"shell_toplevel");
      const replies=()=>W.sends.filter(m=>m.to===CLIENT&&/^(success|failure|error)\(/.test(m.message)).map(m=>m.message);
      async function run(goal,label) {
        const before=replies().length;deliver(W,"'$call'(("+goal+"),[template(ok)])");
        if(!await until(()=>replies().length>before,7000))throw new Error("no answer: "+label);
        check(/^success\(/.test(replies()[before]),label+": "+replies()[before]);
      }
      const make="promise('https://example.org',pending,R,[template(v(ok))]),self(S),";
      const receive="receive({result(A)->true},[timeout(3),on_timeout(throw(no_result))]),A==success([v(ok)],false)";
      await run(make+"spawn((yield(R,A),send(S,result(A))),_,[link(false)]),"+receive,"child collects parent's pending promise");
      await run("self(S),spawn((promise('https://example.org',pending,R,[template(v(ok))]),send(S,created(R))),C,[monitor(true)]),receive({created(R)->true}),receive({down(C,C,true)->true}),yield(R,success([v(ok)],false))","creator exits while its pending promise survives");
      await run("self(S),spawn((promise('https://example.org',true,R,[template(v(ok))]),send(S,created(R))),_,[link(false)]),receive({created(R)->true}),spawn((yield(R,A),send(S,result(A))),_,[link(false)]),"+receive,"sibling collects a sibling's promise");
      await run(make+"spawn(promise_cleanup(R),C,[monitor(true)]),receive({down(C,C,true)->true}),catch(yield(R,_),error(existence_error(promise,R),_),Missing=true),Missing==true","child disposes parent's promise");
      await run(make+"setup_call_cleanup(true,true,promise_cleanup(R)),catch(yield(R,_),error(existence_error(promise,R),_),Missing=true),Missing==true","promise cleanup remains usable in a non-suspending Prolog cleanup handler");
      await run(make+"spawn((yield(R,_),send(S,collected)),C,[link(false)]),receive({collected->true}),catch(yield(R,_),error(existence_error(promise,R),_),Missing=true),Missing==true","cross-engine commit consumes reference exactly once");
      await run(make+"spawn((yield(R,wrong)->send(S,unexpected);send(S,mismatched)),_,[link(false)]),receive({mismatched->true}),catch(yield(R,_),error(existence_error(promise,R),_),Missing=true),Missing==true","output mismatch consumes the selected cross-engine result");
    } finally {await host.stop();}
  },
  async promise_worker_engine_isolation(W, check) {
    await promiseEngineIsolationContract("worker",check);
  },
  async compatibility_promise_engine_isolation(W, check) {
    await promiseEngineIsolationContract("main",check);
    await promiseEngineIsolationContract("main",(ok,label)=>check(ok,"separate main engines: "+label),"main");
  },
  async promise_context_claim_ownership(W, check) {
    const host=scopedWorkerCoordinator(W),store=host.getSwiWasmPromiseContext();
    try {
      const other="7000000001";host.swiWasmActorWorkers[other]={done:false,worker:{postMessage(){}}};
      const event=(owner,type,ref,token)=>host.handleSwiWasmWorkerActorMessage(owner,{data:{type,ref,token}});
      const ref=store.create(()=>({promise:Promise.resolve("success([ok],false)"),cancel(){}}));
      event(PID,"promise_claim",ref,"first");event(other,"promise_release",ref,"first");
      check(store.items[ref].collector.owner===PID,"another actor cannot release a claim even with its token");
      host.releaseSwiWasmPromiseCollectors(PID);event(other,"promise_claim",ref,"replacement");
      event(PID,"promise_release",ref,"first");
      check(store.items[ref].collector.token==="replacement","late cleanup cannot release a replacement actor claim");
      const a=store.create(()=>({promise:new Promise(()=>{}),cancel(){}}));store.claim(a,PID,"own");
      host.releaseSwiWasmPromiseCollectors(PID);
      check(!store.items[a].collector&&store.items[ref].collector.token==="replacement","interruption releases only the interrupted actor claims");
      const first=host.makeBrowserPromiseRef();host.swiWasmIssuedPromiseRefs[first]=true;
      let calls=0;host.randomSwiIdentity=()=>++calls===1?first:"8999999999";
      check(host.makeBrowserPromiseRef()==="8999999999"&&calls===2,"reference history rejects a previously issued number");
      store.dispose(ref);store.dispose(a);
      host.swiWasmActorWorkers[other].done=true;event(other,"promise_claim",ref,"late");
      check(!store.items[ref],"dead actor claim cannot revive a disposed promise");
      const unused={getSwiWasmPromiseContext:host.getSwiWasmPromiseContext,makeBrowserPromiseRef:()=>"1234567891"};
      host.closeSwiWasmPromiseContext.call(unused);
      const closed=unused.getSwiWasmPromiseContext();let rejected=false;
      try {closed.create(()=>({promise:Promise.resolve("late")}));} catch(e) {rejected=/context closed/.test(e.message);}
      check(rejected&&closed.claim("1234567891")==="missing_promise","closing an unused context blocks creation and leaves missing-reference access well defined");
    } finally {await host.stop();}
  },
  async promise_store_lifecycle(W, check) {
    let clock=0,next=1,timerId=0;const timers=new Map();let cancelled=0;
    const store=createSwiWasmPromiseStore({mint:()=>String(next++),ttlMs:300,now:()=>clock,
      setTimer:(fn,delay)=>{const id=++timerId;timers.set(id,{at:clock+delay,fn});return id;},
      clearTimer:id=>timers.delete(id),errorText:e=>"error("+e.message+")"});
    const tick=ms=>{clock+=ms;for(const [id,t] of [...timers])if(t.at<=clock&&timers.delete(id))t.fn();};
    let finish;
    const ref=store.create(()=>({promise:new Promise(resolve=>finish=resolve),cancel:()=>cancelled++}));
    let claim=store.claim(ref);check(store.claim(ref)==="busy_promise","only one collector is admitted");
    for(let i=0;i<50;i++){
      const wait=store.wait(ref,claim,0);tick(0);if(await wait!==null)throw new Error("timeout consumed a promise");
      store.release(ref,claim);claim=store.claim(ref);
    }
    check(timers.size===1&&store.items[ref].collector.waiter===null,"timeouts retain only expiry timer, no completion callbacks/waiters");
    const first=store.wait(ref,claim,-1);finish("success([ok],false)");
    check(await first==="success([ok],false)","completion wakes collector without consuming record");
    store.release(ref,claim);const retry=store.claim(ref);
    check(await store.wait(ref,retry,-1)==="success([ok],false)","interruption before commit preserves ready answer");
    check(store.commit(ref,claim)==="missing_promise"&&store.items[ref].collector.token===retry,"late old collector cannot consume a new collection");
    check(store.commit(ref,retry)==="committed"&&store.claim(ref)==="missing_promise"&&timers.size===0,"commit consumes reference and clears expiry");
    let late;const pending=store.create(()=>({promise:new Promise(resolve=>late=resolve),cancel:()=>cancelled++}));
    claim=store.claim(pending);const waiting=store.wait(pending,claim,10);
    store.dispose(pending);store.dispose(pending);
    check(await waiting==="missing_promise"&&cancelled===1&&timers.size===0,"idempotent disposal cancels pending transport and wakes collector");
    late("late answer");await Promise.resolve();
    check(!store.items[pending],"late completion cannot recreate disposed record");
    const expired=store.create(()=>({promise:new Promise(()=>{}),cancel:()=>cancelled++}));
    claim=store.claim(expired);const expWait=store.wait(expired,claim,-1);tick(300);
    check(await expWait==="missing_promise"&&cancelled===2&&timers.size===0,"expiry disposes pending request and wakes waiting collector");
    const throttled=store.create(()=>({promise:new Promise(()=>{}),cancel:()=>cancelled++}));
    clock+=301;check(store.claim(throttled)==="missing_promise"&&timers.size===0,"access enforces deadline even when background timer is delayed");
    let error;try{store.create(()=>{throw new Error("start failed");});}catch(e){error=e;}
    check(error&&error.message==="start failed"&&Object.keys(store.items).length===0&&timers.size===0,"setup failure rolls back records and timers");
    const readyExpiry=store.create(()=>({promise:Promise.resolve("cached answer")}));await Promise.resolve();
    tick(299);const cachedClaim=store.claim(readyExpiry);check(cachedClaim!=="missing_promise","ready answer retained before creation deadline");store.release(readyExpiry,cachedClaim);
    tick(1);check(store.claim(readyExpiry)==="missing_promise"&&timers.size===0,"ready answer expires at creation deadline without resetting lifetime");
    const cancelThrows=store.create(()=>({promise:new Promise(()=>{}),cancel:()=>{throw new Error("cancel failed");}}));
    check(store.dispose(cancelThrows)===true&&!store.items[cancelThrows]&&timers.size===0,"local cancellation failure cannot undo disposal or mask caller errors");
    const bad=store.create(()=>({promise:Promise.reject(new Error("failed"))}));await Promise.resolve();claim=store.claim(bad);
    check(await store.wait(bad,claim,-1)==="error(failed)","worker rejection becomes a stored answer");store.commit(bad,claim);
    const aborted=store.create(()=>({promise:new Promise(()=>{}),cancel:()=>cancelled++}));claim=store.claim(aborted);
    const abortWait=store.wait(aborted,claim,-1);check(store.interruptCollectors()===1,"main abort releases its active collector");
    check(await abortWait==="missing_promise"&&store.items[aborted]&&store.claim(aborted)!=="busy_promise","abort leaves promise available to retry");store.dispose(aborted);
    check(timers.size===0,"all test resources reclaimed");
  },
  async promise_worker_lifecycle(W, check) {
    W.control.hold=["rpc"];await startToplevel(W);
    async function query(goal,template="R") {const n=W.sends.length;deliver(W,"'$call'(("+goal+"),[template("+template+")])");const m=await nSends(W,n+1);return m[n]||"";}
    check(/waiting/.test(await query("promise('https://example.org',true,Ref),assertz(user:promise_ref(Ref)),yield(Ref,R,[timeout(0),on_timeout(R=waiting)])")),"public timeout callback preserves pending reference");
    check(/checked/.test(await query("user:promise_ref(Ref),number_string(Ref,T),C:=actorPromiseClaim(#T),catch((yield(Ref,_),fail),error(permission_error(collect,promise,Ref),_),R=checked),_:=actorPromiseRelease(#T,#C)")),"public yield rejects competing collector");
    check(/checked/.test(await query("user:promise_ref(Ref),catch((yield(Ref,_,[timeout(0),on_timeout(fail)]),fail),error(timeout_callback_failed(Ref),_),R=checked)")),"failed timeout callback releases collection claim");
    check(/checked/.test(await query("user:promise_ref(Ref),yield(Ref,Outer,[timeout(0),on_timeout((yield(Ref,Inner,[timeout(0)]),Outer=waiting))]),Outer==waiting,Inner==timeout,R=checked")),"timeout callback can re-enter yield after claim release");
    const before=W.sends.length;deliver(W,"'$call'((user:promise_ref(Ref),yield(Ref,R)),[template(R)])");
    await sleep(40);abort(W);let m=await nSends(W,before+1);check(/^abort\(/.test(m[before]||""),"pending yield interrupted");
    const request=W.control.held.shift();W.S.onmessage({data:{command:"reply",id:request.id,ok:true,result:"success([ok],false)"}});
    check(/success\(\[ok\],false\)/.test(await query("user:promise_ref(Ref),yield(Ref,R)")),"retry after interruption collects original answer");
    check(/checked/.test(await query("user:promise_ref(Ref),catch((yield(Ref,_),fail),error(existence_error(promise,Ref),_),R=checked)")),"collected reference invalidated");
    check(/checked/.test(await query("promise('https://example.org',true,Ref),promise_cleanup(Ref),promise_cleanup(Ref),catch((yield(Ref,_),fail),error(existence_error(promise,Ref),_),R=checked)")),"explicit cleanup is idempotent and invalidates reference");
    check(W.posted.some(x=>x.type==="promise_dispose"),"cleanup requests coordinator fetch disposal");
    check(/checked/.test(await query("catch((promise_cleanup(bad),fail),error(type_error(integer,bad),_),R=checked)")),"cleanup validates reference type");
  },
  async promise_worker_ready_interrupt(W, check) {
    W.control.hold=["rpc"];await startToplevel(W);
    deliver(W,"'$call'((promise('https://example.org',true,Ref),assertz(user:ready_ref(Ref)),yield(Ref,R)),[template(R)])");
    check(await until(()=>W.control.held.length===1),"request awaiting completion");
    const original=W.S.actorPromiseWait;let interrupted=false;
    // The wait was already created; interrupt in the next task immediately
    // after the RPC reply wakes it, via the Prolog commit boundary instead.
    const commit=W.S.actorPromiseCommit;
    W.S.actorPromiseCommit=(...args)=>{if(!interrupted){interrupted=true;throw new Error("interrupt before commit");}return commit(...args);};
    const request=W.control.held.shift();W.S.onmessage({data:{command:"reply",id:request.id,ok:true,result:"success([kept],false)"}});
    let m=await nSends(W,1);check(/error\(/.test(m[0]||""),"exception before collection commit unwinds yield");
    W.S.actorPromiseCommit=commit;W.S.actorPromiseWait=original;
    deliver(W,"'$call'((user:ready_ref(Ref),yield(Ref,R)),[template(R)])");m=await nSends(W,2);
    check(/success\(\[kept\],false\)/.test(m[1]||""),"ready answer survives interrupted commit boundary");
  },
  async compatibility_promise_lifecycle(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_promise_lifecycle.pl",source);engine.prolog.query("use_module('/compat_promise_lifecycle.pl')").once();
    const calls=compatibilityClientHarness();calls.hold=true;
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    check(await run("promise('https://example.org',true,Ref),assertz(user:life_ref(Ref)),yield(Ref,R,[timeout(0),on_timeout(R=waiting)]),R==waiting"),"main timeout callback preserves reference");
    check(await run("user:life_ref(Ref),number_string(Ref,T),C:=swiPromiseClaim(#T),catch((yield(Ref,_),fail),error(permission_error(collect,promise,Ref),_),true),_:=swiPromiseRelease(#T,#C)"),"main rejects competing collector");
    check(await run("user:life_ref(Ref),catch((yield(Ref,_,[timeout(0),on_timeout(throw(callback_error))]),fail),callback_error,true)"),"main callback exception releases claim");
    check(await run("user:life_ref(Ref),yield(Ref,Outer,[timeout(0),on_timeout((yield(Ref,Inner,[timeout(0)]),Outer=waiting))]),Outer==waiting,Inner==timeout"),"main timeout callback can re-enter yield after claim release");
    check(await run("user:life_ref(Ref),yield(Ref,R,[timeout(0),on_timeout((promise_cleanup(Ref),R=disposed))]),R==disposed,catch((yield(Ref,_),fail),error(existence_error(promise,Ref),_),true),promise_cleanup(Ref)"),"main cleanup inside callback is idempotent");
    check(Object.keys(global.self._swiPromiseStore.items).length===0,"main disposal removes stored resources");
    let next=9000000000;global.self._swiPromiseStore=createSwiWasmPromiseStore({ttlMs:20,mint:()=>String(next++),errorText:()=>"error(failed)"});
    check(await run("promise('https://example.org',true,Ref),catch((yield(Ref,_,[on_timeout(throw(wrong_callback))]),fail),error(existence_error(promise,Ref),_),true)"),"main expiry wakes yield with existence error, not timeout callback");
    check(calls.promise.at(-1).options.signal.aborted&&Object.keys(global.self._swiPromiseStore.items).length===0,"main expiry aborts local fetch and reclaims record");
    calls.complete();await Promise.resolve();await Promise.resolve();check(Object.keys(global.self._swiPromiseStore.items).length===0,"main late fetch completion ignored");
  },
  async promise_coordinator_disposal(W, check) {
    global.resolveBrowserRpcBaseUri=x=>x;global.window.location={origin:"https://example.org"};
    const host={swiWasmActorWorkers:{a:{},b:{}}};
    host.requestSwiWasmWorkerRpc=workbenchMethod("requestSwiWasmWorkerRpc","swiWasmRemoteWsUrl");
    host.disposeSwiWasmPromiseRequest=workbenchMethod("disposeSwiWasmPromiseRequest","requestSwiWasmWorkerRpc");
    host.releaseSwiWasmPromiseCollectors=workbenchMethod("releaseSwiWasmPromiseCollectors","closeSwiWasmPromiseContext");
    const requests=[];global.fetch=(url,options)=>new Promise((resolve,reject)=>{
      requests.push({resolve,signal:options.signal});options.signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true});
    });
    const message={node:"https://example.org",goal:"true",promise_ref:"123",httpTimeout:100};
    const a=host.requestSwiWasmWorkerRpc(message,"a").catch(e=>e);const b=host.requestSwiWasmWorkerRpc(message,"b");await Promise.resolve();
    host.disposeSwiWasmPromiseRequest("a","123");await a;
    check(requests[0].signal.aborted&&!requests[1].signal.aborted&&Object.keys(host.swiWasmActorWorkers.a.promiseRequests).length===0,"disposal aborts only the matching Worker's fetch");
    requests[1].resolve({ok:true,text:()=>Promise.resolve("% swi_text_1\nsuccess([ok],false)")});await b;
    check(Object.keys(host.swiWasmActorWorkers.b.promiseRequests).length===0,"normal completion releases transport registry");
    global.fetch=()=>{throw new Error("setup failure");};
    const err=await host.requestSwiWasmWorkerRpc(message,"a").catch(e=>e);
    check(err.message==="setup failure"&&Object.keys(host.swiWasmActorWorkers.a.promiseRequests).length===0,"synchronous fetch failure clears timer and registry");
  },
  async supervisor_notification_identity(W, check) {
    wrapperWorkerReplies(W);
    const previous=W.control.reply;
    W.control.reply=m=>{
      if(m.action==="send"&&m.to!==CLIENT){deliver(W,m.message);return {result:true};}
      return previous(m);
    };
    await startToplevel(W);
    async function run(goal){
      const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
      deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
      await until(()=>replies().length>n);
      const reply=replies()[n]||"";if(!/\[checked\],false\)/.test(reply))console.log(reply);
      return /\[checked\],false\)/.test(reply);
    }
    await supervisorNotificationContract(run,check);
  },
  async compatibility_supervisor_notification_identity(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_supervisor_notifications.pl",source);
    check(!!engine.prolog.query("use_module('/compat_supervisor_notifications.pl')").once(),"main supervisor engine loaded");
    spawnOptionMainHarness();
    const queue=[];
    global.self.swiWasmActorReceive=()=>Promise.resolve(queue.shift()||null);
    global.self.swiWasmActorSend=(_pid,msg)=>{queue.push(msg);return Promise.resolve(true);};
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    await supervisorNotificationContract(run,check);
  },
  async supervisor_ordering_bookkeeping(W, check) {
    wrapperWorkerReplies(W);await startToplevel(W);
    async function run(goal){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);const ok=/\[checked\],false\)/.test(m[n]||"");if(!ok)console.log("supervisor order reply: "+m[n]);return ok;}
    const events=()=>({spawn:W.posted.filter(m=>m.action==="name_reserve").map(m=>m.name),exit:W.posted.filter(m=>m.action==="exit").map(m=>m.pid)});
    await supervisorOrderContract(run,events,check);
  },
  async compatibility_supervisor_ordering_bookkeeping(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_supervisor_order.pl",source);
    check(!!engine.prolog.query("use_module('/compat_supervisor_order.pl')").once(),"main supervisor engine loaded");
    const calls=spawnOptionMainHarness();
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    await supervisorOrderContract(run,()=>({spawn:calls.filter(m=>m.action==="name_reserve").map(m=>m.args[1]),exit:calls.filter(m=>m.action==="exit").map(m=>m.args[0])}),check);
  },
  async supervisor_restart_policy(W, check) {
    wrapperWorkerReplies(W);await startToplevel(W);
    async function run(goal){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);return /\[checked\],false\)/.test(m[n]||"");}
    await supervisorRestartPolicyContract(run,()=>W.posted.filter(m=>m.type==="request"&&m.action==="spawn").length,check);
  },
  async compatibility_supervisor_restart_policy(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_restart_policy.pl",source);
    check(!!engine.prolog.query("use_module('/compat_restart_policy.pl')").once(),"main supervisor policy engine loaded");
    const calls=spawnOptionMainHarness();
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    await supervisorRestartPolicyContract(run,()=>calls.filter(m=>m.action==="spawn").length,check);
  },
  async child_spec_supervisor_loop(W, check) {
    await startToplevel(W);
    deliver(W,"'$call'((swi_wasm_actor_bridge:wasm_supervisor_loop(sup(one_for_one,1,5,[],[])),R=stopped),[template(R)])");
    deliver(W,"'$sup'("+CLIENT+"@localhost,901,start_child(child(a,[])))");
    deliver(W,"'$sup'("+CLIENT+"@localhost,902,start_child(child(a,[start(start_sub_supervisor([child(b,[])],[]))])))");
    deliver(W,"'$sup'("+CLIENT+"@localhost,903,count_children)");
    deliver(W,"'$sup_stop'("+CLIENT+"@localhost)");
    const m=await nSends(W,5);
    check(m.some(x=>/^-\(901,error\(error\(existence_error\(option,start\(a\)\)/.test(x)),"malformed request delivers a validation error: "+JSON.stringify(m));
    check(m.some(x=>/^-\(902,error\(error\(existence_error\(option,start\(b\)\)/.test(x)),"nested invalid request delivers a validation error");
    check(m.includes("-(903,[-(specs,0),-(active,0),-(supervisors,0),-(workers,0)])"),"supervisor remains responsive with no children after invalid requests");
    check(m.some(x=>/\[stopped\],false\)/.test(x)),"supervisor loop stops normally after invalid additions");
    check(!W.posted.some(x=>x.type==="request"&&["spawn","reserve_pid","monitor"].includes(x.action)),"invalid additions start no children");
  },
  async child_spec_validation(W, check) {
    wrapperWorkerReplies(W);await startToplevel(W);
    async function run(goal){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);return /\[checked\],false\)/.test(m[n]||"");}
    await childSpecContract(run,check,()=>W.posted.filter(m=>m.type==="request"&&!["send","receive","make_ref"].includes(m.action)).length,false);
    const spawn=W.posted.filter(m=>m.action==="spawn");
    check(spawn.some(m=>m.goal.includes("sup(one_for_one,1,5")),"worker default supervisor settings preserved");
    check(W.posted.some(m=>m.action==="name_reserve"&&m.name==="first"),"worker nested server option precedence preserved");
    check(spawn.some(m=>m.goal.includes("sup(rest_for_one,0,0.25")),"worker nested supervisor settings preserved");
  },
  async compatibility_child_spec_validation(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_children.pl",source);
    check(!!engine.prolog.query("use_module('/compat_children.pl')").once(),"main child validation engine loaded");
    const calls=spawnOptionMainHarness();
    async function run(goal){
      // Keep cyclic test inputs inside Prolog rather than serialising query bindings.
      engine.prolog.query("assertz((user:browser_child_case :- ("+goal+")))").once();
      try {let n=0;await engine.prolog.forEach("user:browser_child_case",()=>n++);return n===1;}
      finally {engine.prolog.query("retractall(user:browser_child_case)").once();}
    }
    await childSpecContract(run,check,()=>calls.length,true);
    check(calls.some(m=>m.action==="spawn"&&m.args[1].includes("sup(one_for_one,1,5")),"main default supervisor settings preserved");
    check(calls.some(m=>m.action==="name_reserve"&&m.args.includes("first")),"main nested server option precedence preserved");
    const mailbox=["'$sup'(caller,901,start_child(child(a,[])))","'$sup'(caller,902,count_children)","'$sup_stop'(caller)"];
    const replies=[];
    global.self.swiWasmActorReceive=()=>Promise.resolve(mailbox.shift()||null);
    global.self.swiWasmActorSend=(pid,msg)=>{replies.push(msg);return Promise.resolve(true);};
    check(await run("swi_wasm_actor_bridge:wasm_supervisor_loop(sup(one_for_one,1,5,[],[]))"),"main supervisor loop survives malformed addition and stops normally");
    check(replies.some(x=>/^-\(901,error\(error\(existence_error\(option,start\(a\)\)/.test(x))&&replies.includes("-(902,[-(specs,0),-(active,0),-(supervisors,0),-(workers,0)])"),"main loop replies with validation error and unchanged child count: "+JSON.stringify(replies));

    check(calls.some(m=>m.action==="spawn"&&m.args[1].includes("sup(rest_for_one,0,0.25")),"main nested supervisor settings preserved");
  },
  async wrapper_option_validation(W, check) {
    wrapperWorkerReplies(W);await startToplevel(W);
    for(const kind of Object.keys(wrapperKinds)) {
      for(const c of wrapperOptionCases(kind)) {
        const n=W.sends.length;deliver(W,"'$call'(("+invalidWrapperGoal(kind,c)+"->R=checked;R=wrong),[template(R)])");
        const m=await nSends(W,n+1);
        check(/\[checked\],false\)/.test(m[n]||""),kind+" rejects "+c[0]+" without binding inputs: "+m[n]);
      }
      const n=W.sends.length;
      deliver(W,"'$call'((Opts=[link(true)|Opts],catch("+wrapperCall(kind)+",error(type_error(list,_),context("+wrapperKinds[kind]+",_)),R=checked)),[template(R)])");
      const m=await nSends(W,n+1);check(/\[checked\],false\)/.test(m[n]||""),kind+" rejects cyclic options");
    }
    const n=W.sends.length;
    deliver(W,"'$call'((catch((swi_wasm_actor_bridge:wasm_child_start(start_sub_supervisor([],[period(0)]),child,[],_),fail),error(domain_error(supervisor_period,0),context(supervisor_spawn/3,_)),R=checked)),[template(R)])");
    const m=await nSends(W,n+1);check(/\[checked\],false\)/.test(m[n]||""),"nested supervisor reaches the same public validation before startup");
    check(!W.posted.some(m=>m.type==="request"&&["reserve_pid","spawn","remote_spawn","remote_toplevel_spawn","statechart_spawn","monitor","register","src_uri"].includes(m.action)),"worker wrapper validation precedes all creation, source, registration and monitor side effects");
  },
  async wrapper_valid_options(W, check) {
    wrapperWorkerReplies(W);await startToplevel(W);
    async function succeeds(goal,label){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);check(/\[checked\],false\)/.test(m[n]||""),label+": "+m[n]);}
    await succeeds("toplevel_spawn(_,[session(true),session(false),time_limit(0.5),idle_limit(infinite),target(client),name(ptcp_test),monitor(true)])","worker valid toplevel settings");
    let req=W.posted.find(m=>m.action==="spawn");
    check(req.goal.includes("ptcp_options(true,0.5,infinite)")&&req.goal.includes("client"),"worker toplevel first session and fractional limit retained");
    await succeeds("toplevel_spawn(_,[node('https://example.org'),session(false),time_limit(infinite),idle_limit(0.25)])","worker remote toplevel supported settings");
    req=W.posted.find(m=>m.action==="remote_toplevel_spawn");
    check(req.session==="false"&&req.timeLimit==="infinite"&&req.idleLimit==="0.25","worker remote lifecycle settings serialized unchanged");
    await succeeds(wrapperSetup+"server_spawn(spawn_callback,Explicit,_,[initial_state(Other),src_list([fact(Explicit,Other)])]),var(Explicit),var(Other)","worker server compatibility metadata keeps arbitrary shared variables");
    await succeeds("supervisor_spawn([],_,[strategy(rest_for_one),strategy(one_for_all),intensity(0),period(0.25)])","worker supervisor zero intensity and fractional period");
    check(W.posted.some(m=>m.action==="spawn"&&m.goal.includes("sup(rest_for_one,0,0.25")),"worker supervisor first strategy retained");
    const chart="'"+simpleChart+"'";
    await succeeds("statechart_spawn(_,[src_uri('https://example.org/chart.xml'),trace(false),trace(true),src_list([support(ok)]),name(chart_test),monitor(true)])","worker statechart URI and duplicate trace remain supported");
    req=W.posted.filter(m=>m.action==="statechart_spawn").at(-1);
    check(req.sourceKind==="text"&&req.source===simpleChart&&req.documentBase==="https://example.org/chart.xml"&&req.trace===false&&req.supportSource.includes("support(ok)"),"worker URI selection, supplemental source and first trace preserved");
    await succeeds("catch((statechart_spawn(_,[src_uri('https://example.org/ignored.xml'),src_text("+chart+")]),fail),error(domain_error(single_statechart_source_option,_),_),true)","worker rejects multiple XML sources before dispatch");
    await succeeds("statechart_spawn(_,[src_text("+chart+"),trace(true)])","worker accepts one text document");
    req=W.posted.filter(m=>m.action==="statechart_spawn").at(-1);
    check(req.sourceKind==="text"&&req.source===simpleChart,"worker first text source wins even after URI");
    await succeeds("statechart_spawn(_,[node('https://example.org'),src_uri('https://example.org/remote.xml'),trace(false),io_target(client)])","worker remote statechart URI still accepted");
    req=W.posted.filter(m=>m.action==="remote_spawn").at(-1);
    check(req.goal.includes("interpret_document_trace(false")&&req.goal.includes("remote.xml")&&req.goal.includes("with_io_target(client"),"worker remote statechart goal and routing unchanged");
  },
  async statechart_invocation_lifecycle(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_invocation.pl",source);
    check(!!engine.prolog.query("use_module('/compat_invocation.pl')").once(),"real main actor bridge loaded");
    check(await loadCompatibilityStatecharts(engine),"real statechart engine loaded");
    const calls=spawnOptionMainHarness();
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    const template=fs.readFileSync(path.join(ROOT,"tests/test_statecharts/statechart-invocation-lifecycle.statechart"),"utf8");
    const text=template.replace("~q","unused")
      .replace("observer(To), self(Chart), send(To,lifecycle(Chart,Event))","assertz(notification(Event))")
      .replace(":- dynamic child/1, observed/1.",":- dynamic child/1, observed/1, notification/1.");
    check(await run("statechart_start(text("+JSON.stringify(text)+")),statechart_in(ready),statechart_wasm:child(C),statechart_wasm:notification(settled(C))"),"spawned event, eventless transition and internal event stabilise before external input");
    check(calls.filter(m=>m.action==="spawn").length===1,"transient state never starts its child");
    check(calls.filter(m=>m.action==="monitor").length===1,"explicit invocation monitor reaches the actor bridge");
    check(await run("statechart_wasm:child(C),statechart_send(down(C,C,exception(broken))),statechart_in(ready),statechart_running,statechart_wasm:notification(child_down(exception(broken))),\\+statechart_wasm:notification(state_done)"),"child termination remains distinct from state completion");
    check(await run("statechart_send(complete),statechart_wasm:notification(state_done),statechart_in(f),\\+statechart_running,statechart_stop"),"final child raises done(owned) and completes the chart");
    const monitorsBefore=calls.filter(m=>m.action==="monitor").length;
    check(await run("statechart_start(text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"><spawn type=\"actor\" goal=\"true\" options=\"[link(false)]\"/></state></statechart>')),statechart_in(s),statechart_stop"),"default invocation accepts only public spawn options");
    check(calls.filter(m=>m.action==="monitor").length===monitorsBefore,"invocation does not add an implicit monitor");
  },
  async statechart_parallel_event_bindings(W, check) {
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    check(await loadCompatibilityStatecharts(engine),"real statechart engine loaded");
    const text=fs.readFileSync(path.join(ROOT,"tests/test_statecharts/statechart-parallel-bindings.statechart"),"utf8");
    let n=0;
    await engine.prolog.forEach("statechart_start(text("+JSON.stringify(text)+")),statechart_send(query(V,V)),var(V),findall(seen(R,X,Y),statechart_wasm:seen(R,X,Y),Rows),Rows==[seen(left,left,left),seen(right,right,right)],statechart_stop",()=>n++);
    check(n===1,"parallel regions retain event aliases and independent bindings after a failed guard");
  },
  async statechart_action_failure_blocks(W, check) {
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    check(await loadCompatibilityStatecharts(engine),"real statechart engine loaded");
    async function run(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    const template=fs.readFileSync(path.join(ROOT,"tests/test_statecharts/statechart-action-errors.statechart"),"utf8");
    const effects="findall(M,statechart_wasm:mark(M),Marks),sort(Marks,Actual),sort([exit_before,exit_other,transition_before,entry_before,entry_other,parallel_exit,parallel_action,parallel_entry],Actual)";
    for(const policy of ["handle","ignore","terminate"]) {
      const text=template.replace("~q","unused").replace("~w",policy)
        .replace("test_parent(Parent), Parent ! Event","assertz(notification(Event))")
        .replace(":- dynamic mark/1.",":- dynamic mark/1,notification/1.");
      const result=policy==="handle"?
        "findall(E-Snapshot,statechart_wasm:notification(handled(E,Snapshot)),Events),Events=[E1-A,E2-B,E3-C],maplist(sort,[A,B,C],[Actual,Actual,Actual]),memberchk(block_error,[E1,E2,E3]),findall(G,member(failure(G),[E1,E2,E3]),[_,_]),statechart_running,statechart_in(b),statechart_in(d)":
        policy==="ignore"?"findall(N,statechart_wasm:notification(N),[]),statechart_send(unrelated),statechart_running,statechart_in(b),statechart_in(d),statechart_wasm:internal_queue([])":
        "statechart_wasm:notification(terminated(Snapshot)),sort(Snapshot,Actual),\\+statechart_running,statechart_in(failed)";
      check(await run("statechart_start(text("+JSON.stringify(text)+")),statechart_send(go),"+effects+","+result+",statechart_stop"),policy+": partial effects retained, other blocks and parallel transition complete before chart error policy");
    }
    for(const fault of ["fail","throw(block_error)"]) {
      const expected=fault==="fail"?"failure(fail)":"block_error";
      check(await run("statechart_start(text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"/></statechart>')),statechart_wasm_runtime:execute_content([script(assertz(statechart_wasm:block_mark(before))),script("+fault+"),script(assertz(statechart_wasm:block_mark(skipped)))]),statechart_wasm:block_mark(before),\\+statechart_wasm:block_mark(skipped),statechart_wasm:internal_queue([error("+expected+")]),retractall(statechart_wasm:block_mark(_)),statechart_stop"),fault+": remainder of the same block skipped and exactly one error queued");
    }
    check(await run("statechart_start(text('<statechart version=\"0.2\" initial=\"f\"><final id=\"f\"><onentry>fail</onentry></final></statechart>')),\\+statechart_running,statechart_in(f),statechart_wasm:internal_queue([error(failure(fail))]),statechart_stop"),"top-level final completion does not wait to handle its queued entry error");
  },
  async statechart_example_13(W,check) { await statechartExampleContract(W,check,'13 spawn-actor.xml',['Received Pong']); },
  async statechart_example_14(W,check) { await statechartExampleContract(W,check,'14 spawn-toplevel.xml',['[q(a)]','[q(b)]','[q(c)]','[q(d)]']); },
  async statechart_example_15(W,check) { await statechartExampleContract(W,check,'15 spawn-server.xml',['reply(1)']); },
  async statechart_example_16(W,check) { await statechartExampleContract(W,check,'16 spawn-supervisor.xml',['[specs-1,active-1,supervisors-0,workers-1]']); },
  async statechart_example_17(W,check) { await statechartExampleContract(W,check,'17 spawn-statechart.xml',['nested(ok)']); },
  async statechart_initial_invocation_failure(W,check) { await statechartStartupFailureContract(W,check); },
  async statechart_monitors_worker(W,check) { await statechartMonitorContract(W,check,false); },
  async statechart_document_worker(W,check) {
    const host=scopedWorkerCoordinator(W),fetched=[],remote=[];
    const base="https://example.org/docs/";
    global.window.location={origin:"https://example.org"};
    const parent=`<statechart version="0.2" initial="s"><state id="s"><go on="probe(To)">statechart_spawn(C,[src_uri('child.xml'),trace(false),link(false)]),send(C,probe(To))</go></state></statechart>`;
    const child=`<statechart version="0.2" initial="s"><state id="s"><go on="probe(To)" to="f">send(To,child_loaded)</go></state><final id="f"/></statechart>`;
    host.loadSwiWasmAssetSource=async uri=>{fetched.push(uri);if(uri===base+"parent.xml")return parent;if(uri===base+"child.xml")return child;throw new Error("chart_document_fetch_failed");};
    host.swiWasmRemoteNodeUrl=workbenchMethod("swiWasmRemoteNodeUrl","loadSwiWasmUriSource");
    host.spawnSwiWasmRemoteActor=async (...args)=>{remote.push(args);return "8800000000@'https://destination.example'";};
    async function run(goal) {
      const replies=()=>W.sends.filter(m=>m.to===CLIENT).map(m=>m.message),n=replies().length;
      deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");
      await until(()=>replies().length>n,20000);const reply=replies()[n]||"";
      if(!/\[checked\],false\)/.test(reply))console.log(reply);
      return /\[checked\],false\)/.test(reply);
    }
    try {
      await startToplevel(W);
      check(await run("self(Self),statechart_spawn(P,[src_uri('"+base+"parent.xml'),trace(false),link(false),monitor(true)]),send(P,probe(Self)),receive({child_loaded->true},[timeout(5),on_timeout(throw(missing_relative_child))]),exit(P,kill),receive({down(P,P,kill)->true},[timeout(5),on_timeout(fail)])"),"caller supplies XML and nested relative document resolves against preserved base");
      check(JSON.stringify(fetched)===JSON.stringify([base+"parent.xml",base+"child.xml"]),"each document is fetched once at its owning caller");
      check(await run("statechart_spawn(_,[node('https://destination.example'),src_uri('"+base+"parent.xml'),trace(false),link(false)])"),"remote chart accepts caller-fetched document");
      check(remote.length===1&&remote[0][1].includes("interpret_document_trace(false")&&remote[0][1].includes("statechart_spawn(C")&&remote[0][1].includes(base+"parent.xml"),"remote payload carries XML and document URI together");
      const created=host.created.length;
      check(await run("catch((statechart_spawn(P,[src_uri('"+base+"missing.xml'),trace(false),link(false)]),fail),Error,true),nonvar(Error),var(P)"),"document fetch failure is synchronous and preserves the result variable");
      check(host.created.length===created,"failed initial fetch creates no chart Worker");
      check(await run("catch((statechart_spawn(_,[src_text('<bad/>'),src_uri('"+base+"missing.xml')]),fail),error(domain_error(single_statechart_source_option,_),_),true)"),"multiple XML sources are rejected before fetching");
      check(fetched.filter(x=>x===base+"missing.xml").length===1,"invalid source cardinality adds no fetch");
    } finally {await host.stop();}
  },
  async compatibility_statechart_routing(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_routing.pl",source);
    check(!!engine.prolog.query("use_module('/compat_routing.pl')").once(),"compatibility runtime loaded");
    check(await loadCompatibilityStatecharts(engine),"real statechart parser/interpreter loaded");
    const calls=spawnOptionMainHarness();
    global.self.swiResolveAssetUrl=uri=>{calls.push({action:"resolve",uri});return new URL(uri,global.self.swiStatechartDocumentBase||"https://example.org/").href;};
    global.self.swiRpcGet=uri=>{calls.push({action:"get",uri});return simpleChart;};
    let next=7400000000;
    global.self.swiWasmStatechartSpawnWorker=(...args)=>{
      // The real main-engine coordinator currently returns a bare local id.
      // The adapter must expose a qualified pid and use that complete reference.
      const pid=String(next++);
      calls.push({action:"statechart",args,pid});
      return Promise.resolve("statechart_spawn_ok("+JSON.stringify(pid)+")");
    };
    async function succeeds(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    const chart="'"+simpleChart+"'";
    const sourceOption=kind=>kind==="text" ? "src_text("+chart+")" : "src_uri('https://example.org/chart.xml')";
    const outgoing=items=>items.filter(m=>["remote","statechart","spawn","reserve","remote_toplevel"].includes(m.action));
    try {
      for(const kind of ["text","uri"]) {
        check(await succeeds("statechart_wasm:statechart_stop"),kind+" begins without a local chart");
        let start=calls.length;
        check(await succeeds("statechart_spawn(Pid,["+sourceOption(kind)+",trace(false),trace(true),io_target(client),name(root_chart),src_list([routing_support("+kind+")])]),Pid=statechart,statechart_wasm:statechart_in(s),statechart_wasm:routing_support("+kind+"),statechart_wasm:trace_disabled,swi_wasm_actor_bridge:io_target(client)"),kind+" local root runs in main engine with source, first trace and I/O settings");
        let items=calls.slice(start);
        check(outgoing(items).length===0,kind+" root creates no worker and sends no remote request");
        check(items.filter(m=>m.action==="get").length===(kind==="uri"?1:0),kind+" root fetches URI only when selected");
        check(items.some(m=>m.action==="name_publish"&&m.args[1]==="root_chart"&&m.args[2]==="statechart"),kind+" root retains name registration");

        start=calls.length;
        check(await succeeds("statechart_wasm:statechart_configuration(Before),statechart_spawn(Pid,[node(localhost),"+sourceOption(kind)+",trace(false),trace(true),name(nested_chart),link(false),io_target(child_client),monitor(true),src_list([child_support("+kind+")])]),Pid\\==statechart,statechart_wasm:statechart_configuration(After),Before==After,statechart_wasm:routing_support("+kind+")"),kind+" nested local chart preserves the running parent");
        items=calls.slice(start);let req=items.find(m=>m.action==="statechart");
        check(outgoing(items).length===1&&!!req,kind+" nested chart uses worker path exclusively");
        check(!!req&&req.args[0]==="text"&&req.args[1]===simpleChart&&req.args[7]===(kind==="text"?"":"https://example.org/chart.xml")&&req.args[2].includes("child_support("+kind+")")&&req.args[3]===""&&items.some(m=>m.action==="name_reserve"&&m.args[1]==="nested_chart")&&req.args[4]==="false"&&req.args[5]==="child_client"&&req.args[6]==="false",kind+" nested worker receives source, name, link, I/O and first trace");
        check(items.filter(m=>m.action==="get").length===(kind==="uri"?1:0),kind+" nested XML is fetched by the caller before Worker dispatch");
        check(!!req&&items.some(m=>m.action==="monitor"&&m.args[0]===req.pid+"@localhost"&&m.args[1]===req.pid+"@localhost"),kind+" nested spawn monitor targets worker pid");

        for(const running of [true,false]) {
          if(!running)check(await succeeds("statechart_wasm:statechart_stop"),kind+" stops parent before remote-only case");
          start=calls.length;
          const stateCheck=running?"statechart_wasm:statechart_in(s),statechart_wasm:routing_support("+kind+"),statechart_wasm:trace_disabled,swi_wasm_actor_bridge:io_target(client)":"\\+ statechart_wasm:statechart_running";
          check(await succeeds("statechart_wasm:statechart_configuration(Before),statechart_spawn(Pid,[node('https://example.org'),"+sourceOption(kind)+",trace(false),trace(true),io_target(remote_client),name(remote_chart),monitor(true),src_list([remote_support("+kind+")])]),Pid=8800000000@'https://example.org',statechart_wasm:statechart_configuration(After),Before==After,"+stateCheck),kind+" explicit remote node preserves local state (running="+running+")");
          items=calls.slice(start);req=items.find(m=>m.action==="remote");
          check(outgoing(items).length===1&&!!req,kind+" remote uses remote path exclusively (running="+running+")");
          check(!!req&&req.args[0].includes("https://example.org")&&req.args[1].includes(kind==="text"?"interpret_text_trace(false":"interpret_document_trace(false")&&req.args[1].includes(simpleChart)&&(kind==="text"||req.args[1].includes("https://example.org/chart.xml"))&&req.args[1].includes("with_io_target(remote_client")&&req.args[2].includes("remote_support("+kind+")"),kind+" remote node receives source, support, I/O and first trace (running="+running+")");
          check(items.filter(m=>m.action==="get").length===(kind==="uri"?1:0),kind+" remote XML is fetched by caller before dispatch (running="+running+")");
          check(items.some(m=>m.action==="name_reserve"&&m.args[1]==="remote_chart")&&items.some(m=>m.action==="name_publish"&&m.args[1]==="remote_chart"&&m.args[2].includes("8800000000"))&&items.some(m=>m.action==="monitor"&&m.args[0].includes("8800000000")&&m.args[1]===m.args[0]),kind+" remote name and caller-side monitor retained (running="+running+")");
        }
      }
      const base="https://example.org/docs/";
      const relativeParent=`<statechart version="0.2" initial="s"><state id="s"><go on="spawn">statechart_spawn(C,[src_uri('child.xml'),trace(false)])</go></state></statechart>`;
      global.self.swiRpcGet=uri=>{calls.push({action:"get",uri});return uri===base+"root.xml"?relativeParent:simpleChart;};
      const start=calls.length;
      check(await succeeds("statechart_wasm:statechart_stop,statechart_spawn(P,[src_uri('"+base+"root.xml'),trace(false)]),P==statechart,statechart_wasm:statechart_send(spawn),statechart_wasm:statechart_in(s)"),"main chart uses its document base when starting a relative nested chart");
      const items=calls.slice(start),request=items.find(m=>m.action==="statechart");
      check(JSON.stringify(items.filter(m=>m.action==="get").map(m=>m.uri))===JSON.stringify([base+"root.xml",base+"child.xml"]),"main caller fetches each relative document once");
      check(!!request&&request.args[0]==="text"&&request.args[1]===simpleChart&&request.args[7]===base+"child.xml","main passes fetched nested XML and its own base to the Worker");
      check(await succeeds("statechart_halt(statechart,stopped)"),"main document chart halts normally");
    } finally { await succeeds("statechart_wasm:statechart_stop"); }
  },
  async compatibility_wrapper_options(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_wrapper_options.pl",source);
    check(!!engine.prolog.query("use_module('/compat_wrapper_options.pl')").once(),"main wrapper engine loaded");
    const calls=spawnOptionMainHarness();
    global.self.swiWasmBehaviourSource=()=>{calls.push({action:"behaviour"});return behaviourSource;};
    global.self.swiWasmRemoteToplevelSpawn=(...args)=>{calls.push({action:"remote_toplevel",args});return Promise.resolve("8800000000@'https://example.org'");};
    global.self.swiWasmStatechartSpawnWorker=(...args)=>{calls.push({action:"statechart",args});return Promise.resolve('statechart_spawn_ok("7400000000@localhost")');};
    global.self.swiResolveAssetUrl=uri=>{calls.push({action:"resolve",uri});return uri;};
    global.self.swiRpcGet=uri=>{calls.push({action:"get",uri});return simpleChart;};
    async function succeeds(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    for(const kind of Object.keys(wrapperKinds)) {
      for(const c of wrapperOptionCases(kind,true))check(await succeeds(invalidWrapperGoal(kind,c)),"main "+kind+" rejects "+c[0]+" without binding inputs");
      engine.prolog.query("assertz((user:wrapper_cycle_"+kind+" :- (Opts=[link(true)|Opts],catch(("+wrapperCall(kind)+",fail),error(type_error(list,_),context("+wrapperKinds[kind]+",_)),true))))").once();
      check(await succeeds("user:wrapper_cycle_"+kind),"main "+kind+" rejects cyclic options");
    }
    check(await succeeds("catch((swi_wasm_actor_bridge:wasm_child_start(start_sub_supervisor([],[period(0)]),child,[],_),fail),error(domain_error(supervisor_period,0),context(supervisor_spawn/3,_)),true)"),"main nested supervisor reaches public validation before startup");
    check(calls.length===0,"main validates before behaviour/source collection, reservation, dispatch, monitor and registration");
    check(await succeeds("toplevel_spawn(_,[session(true),session(false),time_limit(0.5),idle_limit(infinite),target(client),name(ptcp_test),monitor(true)])"),"main valid toplevel settings");
    let req=calls.find(m=>m.action==="spawn");
    check(req.args[1].includes("ptcp_options(true,0.5,infinite)")&&req.args[1].includes("client"),"main first session and fractional limit preserved");
    check(await succeeds("toplevel_spawn(_,[node('https://example.org'),session(false),time_limit(infinite),idle_limit(0.25),src_uri('https://example.org/support.pl')])"),"main remote toplevel with URI source");
    req=calls.find(m=>m.action==="remote_toplevel");
    check(req.args[2]==="false"&&req.args[3]==="infinite"&&req.args[4]==="0.25","main remote toplevel lifecycle preserved");
    check(await succeeds(wrapperSetup+"server_spawn(spawn_callback,Explicit,_,[initial_state(Other),src_list([fact(Explicit,Other)])]),var(Explicit),var(Other)"),"main server state and compatibility metadata stay unbound");
    check(await succeeds("supervisor_spawn([],_,[strategy(rest_for_one),strategy(one_for_all),intensity(0),period(0.25)])"),"main supervisor supports zero intensity and fractional periods");
    check(calls.some(m=>m.action==="spawn"&&m.args[1].includes("sup(rest_for_one,0,0.25")),"main first supervisor strategy retained");
    check(await loadCompatibilityStatecharts(engine),"main real statechart interpreter loaded");
    const chart="'"+simpleChart+"'";
    // Source-selection checks complement the separate three-path routing regression.
    check(await succeeds("catch((statechart_spawn(_,[src_uri('https://example.org/ignored.xml'),src_text("+chart+")]),fail),error(domain_error(single_statechart_source_option,_),_),true)"),"main chart rejects multiple XML sources");
    check(await succeeds("statechart_spawn(_,[src_text("+chart+"),trace(false),trace(true),src_list([support(ok)])])"),"main chart accepts one XML source, duplicate trace and supplemental source");
    check(!calls.some(m=>m.action==="get"),"main text selection does not fetch preceding URI");
    check(await succeeds("catch((swi_wasm_actor_bridge:statechart_spawn_source([src_uri('https://example.org/ignored.xml'),src_text("+chart+")],_,_),fail),error(domain_error(single_statechart_source_option,_),_),true)"),"main XML selection enforces exactly one source");
    check(await succeeds("statechart_wasm:statechart_stop,statechart_spawn(Pid,[src_uri('https://example.org/chart.xml'),trace(false)]),Pid=statechart,statechart_wasm:statechart_in(s)"),"main statechart URI accepted through local dispatch");
    check(await succeeds("statechart_spawn(_,[node('https://example.org'),src_text("+chart+"),trace(false)]),statechart_wasm:statechart_stop"),"main explicit-node chart settings accepted through existing dispatch");
    check(await succeeds("statechart_spawn(_,[node('https://example.org'),src_uri('https://example.org/chart.xml'),trace(false)]),statechart_wasm:statechart_stop"),"main explicit-node URI settings accepted through existing dispatch");
    check(calls.some(m=>m.action==="get"&&m.uri.includes("chart.xml")),"main existing URI-loading path retained");
  },
  async worker_uri_spawn_sources(W, check) {
    const host=scopedWorkerCoordinator(W), originalFetch=global.fetch;
    const fixtures=new Map([
      ["/actor.pl","uri_order(uri)."],
      ["/server.pl","uri_callback(ping,State,pong,State)."],
      ["/top.pl","uri_value(ok)."]
    ]);
    const fetched=[];let releaseFetch;
    const base="https://n3.elfenbenstornet.se";
    global.resolveBrowserRpcLoadUri=runtime.helpers.resolveBrowserRpcLoadUri;
    global.window.location={origin:"http://localhost:3053"};
    host.loadSwiWasmUriSource=workbenchMethod("loadSwiWasmUriSource","loadSwiWasmAssetSource");
    global.fetch=async (url,options)=>{
      if(!String(url).startsWith(base))return originalFetch(url,options);
      fetched.push({url,options});const path=new URL(url).pathname;
      if(path==="/held.pl")return new Promise(resolve=>{releaseFetch=()=>resolve({ok:true,text:async()=>"late_fact(ok)."});});
      if(path==="/network.pl")throw new Error("uri_network_original");
      return {ok:fixtures.has(path),status:fixtures.has(path)?200:404,text:async()=>fixtures.get(path)};
    };
    const uri=name=>"src_uri('"+base+name+"')";
    async function run(goal){
      const n=W.sends.filter(m=>m.to===CLIENT).length;
      deliver(W,"'$call'(("+goal+"->TestResult=checked;TestResult=wrong),[template(TestResult)])");
      await until(()=>W.sends.filter(m=>m.to===CLIENT).length>n,20000);
      const answer=W.sends.filter(m=>m.to===CLIENT)[n]?.message||"";
      if(!/\[checked\],false\)/.test(answer))console.log("URI reply: "+answer);
      return /\[checked\],false\)/.test(answer);
    }
    try {
      await startToplevel(W);
      check(await run("assertz(user:uri_order(copied)),self(Parent),spawn((findall(Item,uri_order(Item),Items),Parent!order(Items)),Child,["+uri("/actor.pl")+",src_list([uri_order(list)]),src_text('uri_order(text1).'),src_predicates([uri_order/1]),"+uri("/actor.pl")+",src_text(\"uri_order(text2).\"),monitor(true)]),receive({order([uri,list,text1,copied,uri,text2])->true}),receive({down(Child,Child,true)->true})"),"real child loads mixed and repeated sources in option-list order");
      check(fetched.length===2&&fetched.every(f=>f.options.credentials==="same-origin"),"repeated URIs fetch separately with existing credential policy");
      check(await run("server_spawn(uri_callback,initial,Server,["+uri("/server.pl")+"]),server_request(Server,ping,pong),monitor(Server,Watch),exit(Server,kill),receive({down(Server,Watch,kill)->true})"),"server callback source loads from URI");
      check(await run("supervisor_spawn([child(probe,[start(server(uri_callback,["+uri("/server.pl")+"]))])],Sup,["+uri("/top.pl")+"]),supervisor_which_children(Sup,[info(probe,Server,_,_)]),server_request(Server,ping,pong),monitor(Sup,Watch),supervisor_halt(Sup),receive({down(Sup,Watch,true)->true})"),"supervisor and nested child server accept URI source loading");
      check(await run("toplevel_spawn(Top,[session(true),"+uri("/top.pl")+"]),toplevel_call_synch(Top,uri_value(X),success(Top,[ok],false),[template(X)]),var(X),monitor(Top,Watch),toplevel_halt(Top),receive({down(Top,Watch,_)->true})"),"toplevel URI source executes with independent goal variables");
      const remote=[];
      host.spawnSwiWasmRemoteActor=(_node,goal,source)=>{remote.push({goal,source,fetched:fetched.length});return Promise.resolve("8800000000@'https://example.org'");};
      check(await run("spawn(uri_order(uri),Remote,[node('https://example.org'),"+uri("/actor.pl")+"]),Remote=8800000000@'https://example.org'"),"remote spawn fetches source in browser before forwarding");
      check(remote.length===1&&remote[0].source==="uri_order(uri)."&&remote[0].fetched===fetched.length,"remote transport receives fetched text only");
      for(const [url,label] of [["https://example.org/blocked.pl","origin"],["file:///tmp/blocked.pl","file"],[base+"/missing.pl","HTTP"],[base+"/network.pl","network"]]) {
        const count=host.created.length,fetches=fetched.length;
        check(await run("catch((spawn(true,Child,[name(uri_failed),monitor(true),src_uri('"+url+"')]),fail),Error,nonvar(Error)),var(Child),whereis(uri_failed,undefined)"),label+" fetch failure leaves pid unbound and releases reserved name");
        check(host.created.length===count&&Object.keys(host.swiWasmNameReservations).length===0,label+" failure creates no child and leaves no reservation");
        if(label==="origin"||label==="file")check(fetched.length===fetches,"disallowed "+label+" is rejected before fetch");
      }
      const created=host.created.length,n=W.sends.filter(m=>m.to===CLIENT).length;
      deliver(W,"'$call'(spawn(true,_,[name(uri_interrupted),"+uri("/held.pl")+"]),[])");
      check(await until(()=>!!releaseFetch),"URI fetch suspends creation while name is reserved");
      abort(W);check(await until(()=>W.sends.filter(m=>m.to===CLIENT).length>n),"interrupted fetch acknowledges abort");
      releaseFetch();
      check(await run("whereis(uri_interrupted,undefined),receive({never->true},[timeout(0)])"),"late fetch completion cannot publish interrupted name and engine remains usable");
      check(host.created.length===created&&Object.keys(host.swiWasmNameReservations).length===0,"interrupted source loading creates no child or reservation leak");
      check(await until(()=>host.live().length===0)&&host.swiWasmActorMonitors.length===0,"URI source tests reclaim children and monitors");
    } finally {global.fetch=originalFetch;await host.stop();}
  },
  async spawn_option_validation(W, check) {
    spawnOptionWorkerReplies(W);await startToplevel(W);
    for(const c of spawnOptionCases()) {
      const n=W.sends.length;deliver(W,"'$call'(("+invalidSpawnGoal(c)+"->R=checked;R=wrong),[template(R)])");
      const m=await nSends(W,n+1);
      check(/\[checked\],false\)/.test(m[n]||""),"worker rejects "+c[0]+" before setup, leaving variables untouched: "+m[n]);
    }
    const n=W.sends.length;
    deliver(W,"'$call'((Opts=[link(true)|Opts],catch(spawn(true,_,Opts),error(type_error(list,_),context(spawn/3,_)),R=checked)),[template(R)])");
    const m=await nSends(W,n+1);check(/\[checked\],false\)/.test(m[n]||""),"worker rejects cyclic options");
    check(!W.posted.some(m=>m.type==="request"&&["reserve_pid","spawn","remote_spawn","monitor","src_uri"].includes(m.action)),"worker invalid options create no pid, worker, remote request, monitor or source fetch");
  },
  async spawn_valid_options_and_wrappers(W, check) {
    spawnOptionWorkerReplies(W);await startToplevel(W);
    async function succeeds(goal,label){const n=W.sends.length;deliver(W,"'$call'(("+goal+"->R=checked;R=wrong),[template(R)])");const m=await nSends(W,n+1);check(/\[checked\],false\)/.test(m[n]||""),label+": "+m[n]);}
    await succeeds("assertz(user:spawn_fact(ok)),spawn(X=Pid,Pid,"+validSpawnOptions+"),var(X),var(T)","worker local spawn preserves goal/pid sharing and option variables");
    let spawns=W.posted.filter(m=>m.type==="request"&&m.action==="spawn");const first=spawns[0];
    check(first.name===""&&W.posted.some(m=>m.action==="name_reserve"&&m.name==="first")&&first.link===false,"worker first duplicate name/link wins");
    check(first.goal.includes(first.pid),"worker binds goal's shared pid before serialization");
    check(["first(a)","second(b)","list_fact(ok)","spawn_fact(ok)"].every(x=>first.source.includes(x)),"worker repeated and mixed sources retained");
    check(W.posted.some(m=>m.action==="monitor"&&m.target===first.pid+"@localhost"&&m.ref===m.target),"worker first monitor(true) installs spawn monitor");
    await succeeds("spawn(true,Pid,[node('https://example.org'),link(false),monitor(true),src_text('remote_fact(ok).')]),Pid=8800000000@'https://example.org'","worker remote dispatch and monitor retained");
    check(W.posted.some(m=>m.action==="remote_spawn"&&m.source.includes("remote_fact(ok)")),"worker remote source forwarded");
    await succeeds(wrapperSetup+"server_spawn(spawn_callback,S,_,[initial_state(S),name(test_server)]),var(S)","worker server wrapper removes initial_state without binding state");
    await succeeds("supervisor_spawn([],_,[strategy(one_for_one),strategy(one_for_all),intensity(2),period(5),name(test_sup)])","worker supervisor wrapper keeps its own options");
    spawns=W.posted.filter(m=>m.action==="spawn");
    check(spawns.some(m=>m.goal.includes("sup(one_for_one,2,5")),"worker supervisor first-occurrence settings reach its state");
    await succeeds("swi_wasm_actor_bridge:wasm_start_child(child(child_actor,[start(true),restart(temporary),shutdown(5),type(worker),significant(false),link(false)]),sup(one_for_one,1,5,[],[]),sup(one_for_one,1,5,[child(child_actor,_,child(child_actor,Original))],[])),memberchk(start(true),Original),memberchk(restart(temporary),Original)","worker child metadata retained in original spec, separated from spawn");
    await succeeds("swi_wasm_actor_bridge:wasm_child_start(server(spawn_callback,[initial_state([])]),child_server,[link(false)],_)","worker server child settings remain supported");
    await succeeds("swi_wasm_actor_bridge:wasm_child_start(start_sub_supervisor([],[strategy(one_for_one),intensity(1),period(5)]),child_sup,[link(false)],_)","worker nested supervisor settings remain supported");
    await succeeds("swi_wasm_actor_bridge:browser_wrapper_spawn_options([initial_state],[initial_state(X),src_list([fact(X)]),unknown(X)],Filtered),Filtered=[src_list([fact(Y)]),unknown(Z)],X==Y,Y==Z,var(X)","wrapper separation preserves sharing and does not hide unknown options");
  },
  async compatibility_spawn_options(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_spawn_options.pl",source);
    check(!!engine.prolog.query("use_module('/compat_spawn_options.pl')").once(),"main engine loaded");
    const calls=spawnOptionMainHarness();
    async function succeeds(goal){let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;}
    for(const c of spawnOptionCases(true))check(await succeeds(invalidSpawnGoal(c)),"main rejects "+c[0]+" without binding options or pid");
    engine.prolog.query("assertz((user:spawn_option_cycle_test :- (Opts=[link(true)|Opts],catch((spawn(true,_,Opts),fail),error(type_error(list,_),context(spawn/3,_)),true))))").once();
    check(await succeeds("user:spawn_option_cycle_test"),"main rejects cyclic options");
    check(calls.length===0,"main invalid options allocate no pid, spawn, remote request, monitor or source fetch");
    check(await succeeds("assertz(user:spawn_fact(ok)),spawn(X=Pid,Pid,"+validSpawnOptions+"),var(X),var(T)"),"main valid spawn retains variable sharing");
    const first=calls.find(m=>m.action==="spawn").args;
    check(first[3]===""&&calls.some(m=>m.action==="name_reserve"&&m.args[1]==="first")&&first[4]==="false"&&first[1].includes(first[0]),"main first name/link and shared goal pid preserved");
    check(["first(a)","second(b)","list_fact(ok)","spawn_fact(ok)"].every(x=>first[2].includes(x)),"main repeated and mixed source transfer retained");
    check(calls.some(m=>m.action==="monitor"&&m.args[0]===first[0]+"@localhost"&&m.args[1]===m.args[0]),"main first monitor(true) retained");
    check(await succeeds("spawn(true,Pid,[node('https://example.org'),link(false),monitor(true),src_uri('https://example.org/source.pl')]),Pid=8800000000@'https://example.org'"),"main remote spawn and URI source retained");
    check(calls.some(m=>m.action==="remote"&&m.args[2].includes("uri_fact(ok)")),"main source URI fetched and passed to remote spawn");
    check(await succeeds(wrapperSetup+"server_spawn(spawn_callback,S,_,[initial_state(S),name(test_server)]),var(S)"),"main server wrapper preserves state sharing");
    check(await succeeds("supervisor_spawn([],_,[strategy(one_for_one),strategy(one_for_all),intensity(2),period(5),name(test_sup)])"),"main supervisor wrapper preserves settings");
    check(calls.some(m=>m.action==="spawn"&&m.args[1].includes("sup(one_for_one,2,5")),"main supervisor first-occurrence settings preserved");
    check(await succeeds("swi_wasm_actor_bridge:wasm_start_child(child(child_actor,[start(true),restart(temporary),shutdown(5),type(worker),significant(false),link(false)]),sup(one_for_one,1,5,[],[]),sup(one_for_one,1,5,[child(child_actor,_,child(child_actor,Original))],[])),memberchk(start(true),Original),memberchk(restart(temporary),Original)"),"main child metadata retained in supervisor state");
    check(await succeeds("swi_wasm_actor_bridge:wasm_child_start(server(spawn_callback,[initial_state([])]),child_server,[link(false)],_)"),"main server child settings remain supported");
    check(await succeeds("swi_wasm_actor_bridge:wasm_child_start(start_sub_supervisor([],[strategy(one_for_one),intensity(1),period(5)]),child_sup,[link(false)],_)"),"main nested supervisor settings remain supported");
    check(await succeeds("swi_wasm_actor_bridge:browser_wrapper_spawn_options([initial_state],[initial_state(X),src_list([fact(X)]),unknown(X)],Filtered),Filtered=[src_list([fact(Y)]),unknown(Z)],X==Y,Y==Z,var(X)"),"main wrapper separation preserves sharing and unknown options");
  },
  async rpc_client_option_validation(W, check) {
    W.control.reply=m=>({result:m.action==="src_uri" ? "p." : m.action==="rpc" ? "success([v(ok)],false)" : true});
    let starts=0,waits=0;
    const start=W.S.actorPromiseStart,wait=W.S.actorPromiseWait;
    W.S.actorPromiseStart=(...a)=>{starts++;return start(...a);};
    W.S.actorPromiseWait=(...a)=>{waits++;return wait(...a);};
    await startToplevel(W);
    for(const c of clientOptionCases()){
      const n=W.sends.length;
      deliver(W,"'$call'(("+invalidClientGoal(c)+"->R=checked;R=wrong),[template(R)])");
      const m=await nSends(W,n+1);
      check(/\[checked\],false\)/.test(m[n]||""),c.kind+" rejects "+c.options+" without binding option variables: "+m[n]);
    }
    const n=W.sends.length;
    deliver(W,"'$call'((Opts=[limit(2)|Opts],catch(rpc('https://example.org',p,Opts),error(type_error(list,_),context(rpc/3,_)),R=checked)),[template(R)])");
    const m=await nSends(W,n+1);
    check(/\[checked\],false\)/.test(m[n]||""),"cyclic option list rejected");
    check(starts===0&&waits===0,"invalid options allocate no promise and start no wait");
    check(!W.posted.some(m=>m.type==="request"&&["rpc","src_uri"].includes(m.action)),"invalid options trigger no RPC or source fetch");
  },
  async rpc_http_fields_worker(W,check) { await rpcHeaderContract(W,check,false); },
  async compatibility_rpc_http_fields(W,check) { await rpcHeaderContract(W,check,true); },
  async rpc_request_deadlines_worker(W,check) { await rpcDeadlineContract(W,check,false); },
  async compatibility_rpc_request_deadlines(W,check) { await rpcDeadlineContract(W,check,true); },
  async rpc_client_valid_options_and_retry(W, check) {
    const requests=[];
    W.control.reply=m=>{
      if(m.action==="rpc"){requests.push(m);return {result:"success([-(ok,ok)],false)"};}
      return {result:m.action==="src_uri" ? "uri_fact(ok)." : true};
    };
    await startToplevel(W);
    deliver(W,"'$call'((assertz(user:client_fact(ok)),promise('https://example.org',p(X),Ref,[template(X-X),template(ignored),offset(2),offset(9),limit(3),limit(8),once(false),once(true),timeout(-2),http_timeout(3),http_timeout(-3),src_text('first(a).'),src_text(\"second(b).\"),src_list([list_fact(ok)]),src_uri('https://example.org/source.pl'),src_predicates([client_fact/1])]),var(X),yield(Ref,Answer),var(X)),[template(Answer)])");
    let m=await nSends(W,1);
    check(/success\(\[-\(ok,ok\)\],false\)/.test(m[0]||""),"promise template keeps variable sharing: "+m[0]);
    const req=requests[0]||{};
    check(req.offset===2&&req.limit===3&&req.once===false,"first occurrence of duplicate options still wins");
    check(req.remoteTimeout===0&&req.httpTimeout===3,"negative transport timeouts retain normalization");
    check(["first(a)","second(b)","list_fact(ok)","uri_fact(ok)","client_fact(ok)"].every(part=>(req.loadText||"").includes(part)),"repeated and mixed source options remain additive");
    const variable=/p\(([_A-Za-z][A-Za-z0-9_]*)\)/.exec(req.goal||"");
    check(!!variable&&req.template==="-("+variable[1]+","+variable[1]+")","serialized goal and template share the same variable");
    const before=W.sends.length;
    deliver(W,"'$call'(promise('https://example.org',p,Ref),[template(Ref)])");
    await nSends(W,before+1);
    // A promise reference may arrive before its asynchronous RPC starts.
    await until(()=>requests.length >= 2,5000);
    check(requests.length >= 2,"second RPC dispatched");
    if (requests.length < 2) return;
    check(requests[1].remoteTimeout===-1&&requests[1].httpTimeout===-1,"worker omission retains backend timeout defaults");
    W.control.hold=["rpc"];
    const next=W.sends.length;
    deliver(W,"'$call'((promise('https://example.org',p,Ref),assertz(user:client_ref(Ref)),catch(yield(Ref,R,[timeout(0),on_timeout(R=bad),unknown(1)]),error(domain_error(yield_option,unknown(1)),_),true),var(R),yield(Ref,Early,[timeout(0),on_timeout(Early=waiting)])),[template(Early)])");
    m=await nSends(W,next+1);
    check(/\[waiting\],false\)/.test(m[next]||""),"invalid yield neither consumes pending promise nor runs callback: "+m[next]);
    const callbackQuery=W.sends.length;
    deliver(W,"'$call'((assertz(client_options_cb:answer(chosen)),user:client_ref(Ref),yield(Ref,R,client_options_cb:[timeout(0),on_timeout(answer(R))])),[template(R)])");
    m=await nSends(W,callbackQuery+1);
    check(/\[chosen\],false\)/.test(m[callbackQuery]||""),"qualified callback retains its caller module and answer variable");
    await until(()=>W.control.held.length > 0,5000);
    check(W.control.held.length > 0,"pending RPC reached the coordinator");
    if (!W.control.held.length) return;
    const held=W.control.held.shift();
    W.S.onmessage({data:{command:"reply",id:held.id,ok:true,result:"success([done],false)"}});
    const last=W.sends.length;
    deliver(W,"'$call'((user:client_ref(Ref),catch(yield(Ref,_,[timeout(bad)]),error(type_error(number,bad),_),true),yield(Ref,Answer)),[template(Answer)])");
    m=await nSends(W,last+1);
    check(/success\(\[done\],false\)/.test(m[last]||""),"invalid yield preserves a ready promise for a valid retry: "+m[last]);
  },
  async compatibility_rpc_client_options(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_options.pl",source);
    check(!!engine.prolog.query("use_module('/compat_options.pl')").once(),"compatibility client loads");
    const calls=compatibilityClientHarness();
    const workerText=fs.readFileSync(path.join(ROOT,"web/swi_wasm_actor_worker.js"),"utf8");
    const generated=workerText.split("\n").filter(x=>x.startsWith('      "')).map(x=>{try{return JSON.parse(x.trim().replace(/,$/,""));}catch(_){return "";}}).join("\n");
    const schema=(text,end)=>text.slice(text.indexOf("% Inspect the original options"),text.indexOf(end)).trim();
    check(schema(source,"rpc(URL, Goal) :-")===schema(generated,"rpc(Node, Goal) :-"),"both browser engines use the same validation schema");
    async function succeeds(goal){let count=0;await engine.prolog.forEach(goal,()=>count++);return count===1;}
    for(const c of clientOptionCases())check(await succeeds(invalidClientGoal(c)),c.kind+" rejects "+c.options+" before side effects");
    // Keep the cyclic term inside Prolog; the WASM answer converter cannot
    // serialize rational trees as JavaScript query bindings.
    engine.prolog.query("assertz((user:client_option_cycle_test :- (Opts=[limit(1)|Opts],catch((rpc('https://example.org',p,Opts),fail),error(type_error(list,_),context(rpc/3,_)),true))))").once();
    check(await succeeds("user:client_option_cycle_test"),"main-engine rejects cyclic option list");
    check(calls.rpc.length===0&&calls.source.length===0&&calls.promise.length===0&&calls.wait===0,"invalid options cause no network, promise creation or waiting");
    check(await succeeds("assertz(user:client_fact(ok)),promise('https://example.org',p(X),Ref,[template(X-X),template(ignored),offset(2),offset(9),limit(3),limit(8),once(false),once(true),timeout(-2),http_timeout(3),http_timeout(-3),src_text('first(a).'),src_text(\"second(b).\"),src_list([list_fact(ok)]),src_uri('https://example.org/source.pl'),src_predicates([client_fact/1])]),var(X),yield(Ref,success([ok-ok],false)),var(X)"),"main-engine valid promise retains template sharing");
    const url=new URL(calls.promise[0].url),load=url.searchParams.get("src_text")||"";
    check(url.searchParams.get("offset")==="2"&&url.searchParams.get("limit")==="3"&&!url.searchParams.has("once")&&url.searchParams.get("timeout")==="0","main-engine precedence and timeout normalization preserved");
    check(["first(a)","second(b)","list_fact(ok)","uri_fact(ok)","client_fact(ok)"].every(part=>load.includes(part)),"main-engine additive sources unchanged");
    check(await succeeds("catch((rpc('https://example.org',p,[timeout(none)]),fail),error(type_error(number,none),context(rpc/3,_)),true)"),"main-engine numeric timeout convention unchanged");
    calls.hold=true;
    check(await succeeds("promise('https://example.org',p,Ref),assertz(user:client_ref(Ref)),catch(yield(Ref,R,[timeout(0),on_timeout(R=bad),unknown(1)]),error(domain_error(yield_option,unknown(1)),_),true),var(R),yield(Ref,Early,[timeout(0),on_timeout(Early=waiting)]),Early==waiting"),"main-engine invalid yield preserves pending reference and callback sharing");
    check(await succeeds("assertz(client_options_cb:answer(chosen)),user:client_ref(Ref),yield(Ref,R,client_options_cb:[timeout(0),on_timeout(answer(R))]),R==chosen"),"main-engine qualified callback preserves context and sharing");
    calls.complete();await sleep(0);
    check(await succeeds("user:client_ref(Ref),catch(yield(Ref,_,[timeout(bad)]),error(type_error(number,bad),_),true),yield(Ref,success([done],false))"),"main-engine invalid yield preserves ready answer for retry");
    check(Object.keys(global.self._swiPromiseStore.items).length===0,"valid final yield consumes the promise normally");
  },
  async worker_scope_results(W, check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);
      const queries=[
        ["parallel([(sleep(0.1),X=slow),Y=fast])","X-Y","[-(slow,fast)]"],
        ["first_solution(X,[(sleep(1),X=slow),X=fast])","X","[fast]"],
        ["first_solution(X,[exit(killed),(sleep(0.1),X=ok)],[on_error(continue)])","X","[ok]"],
        ["(parallel([fail,receive({never->true})])->X=bad;X=failed)","X","[failed]"],
        ["catch(parallel([throw(original),receive({never->true})]),X,true)","X","[original]"],
        ["(parallel([X=a,X=b])->R=bad;R=mismatch)","R","[mismatch]"],
        ["first_solution(X,[fail,X=ok])","X","[ok]"],
        ["(parallel([]),\\+first_solution(_,[]),R=empty)","R","[empty]"]
      ];
      for(const [goal,template,expected] of queries){
        const before=W.sends.length;
        deliver(W,"'$call'("+goal+",[template("+template+")])");
        const m=await nSends(W,before+1,15000);
        check((m[before]||"").includes(expected+",false)"),"public combinator result: "+m[before]);
        check(await until(()=>host.scopeCount()===0&&host.live().length===0),"scope and workers reclaimed");
        check(host.swiWasmActorMonitors.length===0,"no leftover worker monitors");
      }
    } finally {await host.stop();}
  },
  async worker_scope_partial_startup(W, check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);
      // Unrelated actor and explicit monitor must survive failed startup.
      const unrelated=await host.spawnSwiWasmWorkerActorReady("receive({stop->true})","","7999999999","","actor",{});
      host.monitorSwiWasmActor(PID,unrelated,"unrelated_ref");
      for(const name of ["parallel([receive({never->true}),true])","first_solution(X,[receive({never->true}),X=ok])"]){
        host.options.failAt=host.calls+2;
        host.options.extraAt=host.calls+1;
        deliver(W,"unrelated_payload");
        const before=W.sends.length;
        deliver(W,"'$call'(catch("+name+",E,(R := workerTestError(#E))),[template(R)])");
        const m=await nSends(W,before+1,15000);
        check((m[before]||"").includes("[startup_original],false)"),"original startup error preserved: "+m[before]);
        check(await until(()=>host.scopeCount()===0&&host.live().length===1),"earlier and partially started workers stopped");
        check(host.live()[0]===unrelated&&host.swiWasmActorMonitors.length===1,"unrelated actor and monitor survive");
        check(Object.keys(host.swiWasmReservedWorkerActorPids).length===0,"no abandoned pid reservation");
        const next=W.sends.length;
        deliver(W,"'$call'((receive({unrelated_payload->true}),receive({down("+host.extraPid+"@localhost,"+host.extraRef+",_)->Seen=kept},[timeout(1),on_timeout(Seen=lost)])),[template(Seen)])");
        const replies=await nSends(W,next+1);
        check(/\[kept\],false\)/.test(replies[next]||""),"unrelated payload and explicit monitor on a scoped worker survive cleanup");
      }
    } finally {await host.stop();}
  },
  async worker_scope_abort_startup(W, check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);host.options.holdReady=true;
      deliver(W,"'$call'(parallel([receive({never->true}),true]),[])");
      check(await until(()=>!!host.heldReady,10000),"startup is waiting for readiness");
      abort(W);
      const m=await nSends(W,1);
      check(/^abort\(/.test(m[0]||""),"abort during startup acknowledged");
      check(await until(()=>host.live().length===0&&host.scopeCount()===0),"in-flight startup worker reclaimed");
      check(host.swiWasmActorMonitors.length===0,"late readiness cannot install a monitor");
      host.handleSwiWasmWorkerActorMessage(host.created[0],{data:host.heldReady});
      await sleep(20);
      check(host.live().length===0&&host.swiWasmActorMonitors.length===0,"late ready event cannot resurrect a withdrawn worker");
      host.options.holdReady=false;
      deliver(W,"'$call'(X=ok,[template(X)])");
      const all=await nSends(W,2);
      check(/\[ok\],false\)/.test(all[1]||""),"persistent caller remains usable");
    } finally {await host.stop();}
  },
  async worker_scope_abandoned_reservation_and_cut(W, check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);
      host.options.holdReservation=true;
      deliver(W,"'$call'(parallel([true]),[])");
      check(await until(()=>!!host.heldReservation),"reservation recorded before its reply is delivered");
      abort(W);
      await nSends(W,1);
      check(await until(()=>host.scopeCount()===0),"scope closes during reservation wait");
      check(Object.keys(host.swiWasmReservedWorkerActorPids).length===0&&host.created.length===0,"unlaunched reservation reclaimed without starting a worker");
      host.options.holdReservation=false;
      W.S.onmessage({data:host.heldReservation});
      deliver(W,"'$call'(once(swi_wasm_actor_bridge:with_worker_scope(S,(swi_wasm_actor_bridge:spawn_scoped_worker(S,receive({never->true}),_),member(X,[a,b])))),[template(X)])");
      const m=await nSends(W,2,15000);
      check(/\[a\],false\)/.test(m[1]||""),"cut preserves the selected alternative: "+m[1]);
      check(await until(()=>host.scopeCount()===0&&host.live().length===0),"cut closes the scope and stops its worker");
    } finally {await host.stop();}
  },
  async worker_scope_abort_wait(W, check) {
    const host=scopedWorkerCoordinator(W);
    try {
      await startToplevel(W);
      for(const goal of ["parallel([receive({never->true}),receive({never->true})])","first_solution(X,[receive({never->true}),receive({never->true})])"]){
        const before=W.sends.length;
        deliver(W,"'$call'("+goal+",[])");
        check(await until(()=>host.swiWasmActorMonitors.length===2,10000),"workers started and result wait active");
        abort(W);
        const m=await nSends(W,before+1);
        check(/^abort\(/.test(m[before]||""),"wait abort acknowledged");
        check(await until(()=>host.scopeCount()===0&&host.live().length===0),"abandoned workers stopped");
        check(host.swiWasmActorMonitors.length===0,"abandoned worker monitors removed");
      }
    } finally {await host.stop();}
  },
  async remote_monitor_reference_wire(W, check) {
    // Feed actual native response JSON into the unchanged browser matcher.
    const node="http://monitor.test:3053",pid="123@'"+node+"'";
    const responseFile=path.join(NATIVE_ROOT,"prolog/web_prolog/node_response.pl").replace(/'/g,"''");
    const goal="use_module('"+responseFile+"'),node_runtime_state:register_node_runtime(-77124,_{url:'"+node+"'}),node_runtime_state:with_node_port_context(-77124,findall(JSON,(member(Ref,[@(123,'"+node+"'),456,9007199254740993]),node_response:answer_to_json(down(@(123,'"+node+"'),Ref,true),JSON)),Frames)),http_json:atom_json_dict(Text,Frames,[]),writeln(Text)";
    const result=spawnSync(process.env.SWIPL||"swipl",["-q","-g",goal,"-t","halt"],{encoding:"utf8",timeout:10000});
    if(result.status!==0)throw new Error("native reference fixture failed: "+(result.stderr||result.error));
    const frames=JSON.parse(result.stdout.trim());
    check(frames.every(frame=>frame.pid===123),"native actor pid retains local integer representation");
    check(frames[0].ref===pid,"native pid-shaped reference retains full node");
    check(frames[1].ref===456&&frames[2].ref==="9007199254740993","ordinary and large integer references retain their wire conventions");
    const host=serverMonitorCoordinator(()=>{});
    host.parseSwiWasmRemoteActorPid=text=>text===pid ? {node,pid:123}:null;
    host.takeSwiWasmRemoteMonitor=workbenchMethod("takeSwiWasmRemoteMonitor","monitorSwiWasmActor");
    host.swiWasmActorMonitors=[{watcher:"main",pid,ref:pid},{watcher:"worker",pid,ref:"456"}];
    check(!host.takeSwiWasmRemoteMonitor(node,123,"123")&&host.swiWasmActorMonitors.length===2,"shortened stale reference cannot select a different monitor");
    check(!host.takeSwiWasmRemoteMonitor("http://other.test",123,frames[0].ref),"monitor remains restricted to its connection");
    const first=host.takeSwiWasmRemoteMonitor(node,frames[0].pid,frames[0].ref);
    check(first&&first.watcher==="main"&&host.swiWasmActorMonitors.length===1,"spawn reference matches and removes only its own monitor");
    check(!host.takeSwiWasmRemoteMonitor(node,frames[0].pid,frames[0].ref)&&host.swiWasmActorMonitors.length===1,"late notification for removed reference leaves other monitor intact");
    const second=host.takeSwiWasmRemoteMonitor(node,frames[1].pid,String(frames[1].ref));
    check(second&&second.watcher==="worker"&&host.swiWasmActorMonitors.length===0,"independent monitor on same actor still matches and cleans up");
  },
  async server_monitor_pending_install(W, check) {
    const messages=[], wire=[];
    const host=serverMonitorCoordinator(text=>messages.push(text));
    let connect;
    const connected=new Promise(resolve=>{connect=resolve;});
    host.parseSwiWasmRemoteActorPid=pid=>pid==="remote" ? {node:"remote_node",pid:123} : null;
    host.ensureSwiWasmRemoteActorConnection=()=>connected;
    const installing=host.monitorSwiWasmActor("main","remote","8765432100");
    host.swiWasmActorMonitors.push({watcher:"main",pid:"other",ref:"unrelated"});
    host.cleanupSwiWasmServerMonitor("main","8765432100");
    check(messages.length===1 && messages[0]==="'$server_monitor_cleaned'(8765432100)","cleanup acknowledges local removal without waiting for connection");
    connect({socket:{send:text=>wire.push(JSON.parse(text))}});
    check(await installing===false,"withdrawn monitor is not installed when connection finishes");
    await Promise.resolve();
    check(!wire.some(m=>m.command==="monitor"),"no remote monitor is recreated after cleanup");
    check(host.swiWasmActorMonitors.length===1 && host.swiWasmActorMonitors[0].ref==="unrelated","unrelated monitor retained");
    const demonitor=host.demonitorSwiWasmActor;
    host.demonitorSwiWasmActor=function(w,r) { demonitor.call(this,w,r); return Promise.reject(new Error("transport_failed")); };
    host.cleanupSwiWasmServerMonitor("main","unrelated");
    await new Promise(resolve=>setImmediate(resolve));
    check(host.swiWasmActorMonitors.length===0 && messages.length===2,"transport rejection is handled after local cleanup");
    host.takeSwiWasmRemoteMonitor=workbenchMethod("takeSwiWasmRemoteMonitor","monitorSwiWasmActor");
    host.swiWasmActorMonitors=[{watcher:"main",pid:"remote",ref:"remaining"}];
    check(!host.takeSwiWasmRemoteMonitor("remote_node",123,"retired"),"late down for retired ref cannot consume another monitor on the same actor");
    check(host.swiWasmActorMonitors.length===1,"other reference remains installed after late down");
    check(!host.takeSwiWasmRemoteMonitor("different_node",123,"remaining"),"remote down is restricted to its connection");
    check(!!host.takeSwiWasmRemoteMonitor("remote_node",123,"remaining") && host.swiWasmActorMonitors.length===0,"matching remote down still retires its own monitor");
  },
  async server_monitor_scopes(W, check) {
    const host = installServerMonitorCoordinator(W);
    await startToplevel(W);
    // A timed-out callback retains alternatives until cut/exhaustion. Cleanup
    // discards both deferred down messages and host-mailbox messages for its ref.
    deliver(W, "'$call'((monitor(server,M),monitor(other,U),self(S),send(S,down(other,U,keep)),findall(X,server_yield(42,M,X,[timeout(0),on_timeout((member(X,[a,b]),swi_wasm_actor_bridge:defer_message(down(server,M,old),_)))]),Xs),receive({down(other,U,keep)->true}),receive({down(server,M,_) -> Stale=yes},[timeout(0),on_timeout(Stale=no)]),swi_wasm_actor_bridge:receive({never->true},[timeout(0)]),findall(R,swi_wasm_actor_bridge:retiring_server_monitor(R),Retired)),[template(Xs-Stale-Retired)])");
    const m = await nSends(W, 1);
    check(/\[-\(-\(\[a,b\],no\),\[\]\)\],false\)/.test(m[0] || ""), "callback alternatives, flush and barrier: " + m[0]);
    check(host.cleaned.length === 1, "one monitor cleanup for the completed wait");
    check(host.swiWasmActorMonitors.length === 1 && host.swiWasmActorMonitors[0].pid === "other", "unrelated monitor remains installed");
    const tests = [
      ["(monitor(server,M),self(S),send(S,42-wrong),(server_yield(42,M,wanted,[])->R=bad;R=mismatch))", "mismatch"],
      ["(monitor(server,M),(server_yield(42,M,_,[timeout(0),on_timeout(fail)])->R=bad;R=failed))", "failed"],
      ["(monitor(server,M),catch(server_yield(42,M,_,[timeout(0),on_timeout(throw(original))]),R,true))", "original"],
      ["(monitor(server,M),self(S),send(S,down(server,M,dead)),catch(server_yield(42,M,_,[]),R,true))", "server_down(dead)"],
      ["(monitor(server,M),once(server_yield(42,M,R,[timeout(0),on_timeout(member(R,[first,second]))])))", "first"],
      ["(monitor(server,M),swi_wasm_actor_bridge:defer_message(down(other,_,application),_),server_yield(42,M,_,[timeout(0)]),swi_wasm_actor_bridge:deferred(down(other,V,application)),var(V),R=preserved)", "preserved"]
    ];
    for (const [goal, result] of tests) {
      const before = W.sends.length, cleaned = host.cleaned.length;
      deliver(W,"'$call'("+goal+",[template(R)])");
      const replies = await nSends(W,before+1);
      check((replies[before] || "").includes("["+result+"],false)"),"wait outcome preserved: "+replies[before]);
      check(host.cleaned.length===cleaned+1 && host.swiWasmActorMonitors.length===1,"only the wait's monitor removed");
    }
  },
  async server_promise_setup_cleanup(W, check) {
    const host = installServerMonitorCoordinator(W);
    await startToplevel(W);
    W.control.sendError = "send_original";
    W.S.serverTestErrorMessage = error => error.message;
    const demonitor = host.demonitorSwiWasmActor;
    host.demonitorSwiWasmActor = function(watcher, ref) {
      demonitor.call(this, watcher, ref);
      throw new Error("cleanup_must_not_replace_original");
    };
    deliver(W,"'$call'(catch(server_promise(server,request,_,_),E,(Text := serverTestErrorMessage(#E))),[template(Text)])");
    let m = await nSends(W, 2); // request send + toplevel answer
    check(/send_original/.test(m[m.length-1] || ""),"send exception preserved: "+m.join(" | "));
    check(host.cleaned.length===1 && host.swiWasmActorMonitors.length===0,"setup/send exception withdraws monitor");
    W.control.sendError = null;
    // Force plain failure after installation by using a prebound request reference.
    deliver(W,"'$call'((server_promise(server,request,not_a_number,_)->R=bad;R=failed),[template(R)])");
    m = await nSends(W, 3);
    check(/\[failed\],false\)/.test(m[m.length-1] || ""),"setup failure remains failure: "+m[m.length-1]);
    check(host.cleaned.length===2 && host.swiWasmActorMonitors.length===0,"setup failure withdraws monitor");
    // Installation precedes the request and its toplevel answer. Wait for
    // both sends so neither can be mistaken for the next call's exception.
    const expected = W.sends.length + 2;
    deliver(W,"'$call'(server_promise(server,request,Ref,M),[template(Ref-M)])");
    const replies = await nSends(W, expected);
    check(/^success[(]/.test(replies[expected - 1] || ""), "successful promise answered before the next request");
    check(host.swiWasmActorMonitors.length===1 && host.cleaned.length===2,"successful promise retains its monitor");
    W.control.monitorError = "install_original";
    const before=W.sends.length;
    deliver(W,"'$call'(catch(server_promise(server,request,_,_),E,(Text := serverTestErrorMessage(#E))),[template(Text)])");
    const all=await nSends(W,before+1);
    check((all[before] || "").includes("[install_original],false)"),"monitor-install exception preserved");
    check(host.cleaned.length===3 && host.swiWasmActorMonitors.length===1,"failed installation removes only its own monitor");
  },
  async server_request_reply_cleanup(W, check) {
    const host=installServerMonitorCoordinator(W);
    W.control.serverReply=true;
    await startToplevel(W);
    deliver(W,"'$call'(server_request(server,request,Reply,[]),[template(Reply)])");
    const m=await nSends(W,2);
    check(/\[ok\],false\)/.test(m[1] || ""),"successful request still returns the server reply: "+m.join(" | "));
    check(host.cleaned.length===1 && host.swiWasmActorMonitors.length===0,"successful reply withdraws the request monitor");
    check(!W.posted.some(x=>x.action==="exit"),"cleanup does not cancel the server");
  },
  async server_wait_abort_cleanup(W, check) {
    const host = installServerMonitorCoordinator(W);
    await startToplevel(W);
    deliver(W,"'$call'((monitor(other,U),monitor(server,M),server_yield(42,M,_,[])),[])");
    check(await until(()=>host.swiWasmActorMonitors.length===2),"both monitors installed before abort");
    abort(W);
    const m = await nSends(W,1);
    check(/^abort\(/.test(m[0] || ""),"abort acknowledgement preserved: "+m[0]);
    check(await until(()=>host.cleaned.length===1),"interrupted wait initiates cleanup");
    check(host.swiWasmActorMonitors.length===1 && host.swiWasmActorMonitors[0].pid==="other","abort preserves unrelated monitor");
    deliver(W,"'$call'((receive({never->true},[timeout(0)]),findall(R,swi_wasm_actor_bridge:retiring_server_monitor(R),Rs)),[template(Rs)])");
    const replies=await nSends(W,2);
    check(/\[\[\]\],false\)/.test(replies[1] || ""),"retirement bookkeeping cleared after barrier: "+replies[1]);
  },
  async compatibility_server_monitor_cleanup(W, check) {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compat_server.pl",source);
    check(!!engine.prolog.query("use_module('/compat_server.pl')").once(),"compatibility runtime loaded");
    const queue=[];
    const host=serverMonitorCoordinator(text=>queue.push(text));
    let next=8765432100;
    global.self.swiWasmActorMakeRef=()=>String(next++);
    global.self.swiWasmActorMonitor=(pid,ref)=>Promise.resolve(host.monitorSwiWasmActor("main",pid,ref));
    global.self.swiWasmServerMonitorCleanup=ref=>{
      host.cleaned.push(ref);
      queue.push("down(server,"+ref+",queued)");
      host.cleanupSwiWasmServerMonitor("main",ref);
      return true;
    };
    global.self.swiWasmActorReceive=()=>Promise.resolve(queue.length ? queue.shift() : null);
    global.self.swiWasmActorSend=()=>Promise.resolve(true);
    async function succeeds(goal) { let count=0; await engine.prolog.forEach(goal,()=>count++); return count===1; }
    check(await succeeds("(monitor(server,M),monitor(other,U),findall(X,server_yield(42,M,X,[timeout(0),on_timeout((member(X,[a,b]),swi_wasm_actor_bridge:defer_message(down(server,M,old),_)))]),[a,b]),receive({down(server,M,_)->fail},[timeout(0)]),findall(R,swi_wasm_actor_bridge:retiring_server_monitor(R),[]))"),"compatibility callbacks, deferred/queued flush and barrier");
    check(host.cleaned.length===1 && host.swiWasmActorMonitors.length===1 && host.swiWasmActorMonitors[0].pid==="other","compatibility preserves unrelated monitor");
    for (const goal of [
      "(monitor(server,M),swi_wasm_actor_bridge:defer_message(42-wrong,_),\\+server_yield(42,M,wanted,[]))",
      "(monitor(server,M),\\+server_yield(42,M,_,[timeout(0),on_timeout(fail)]))",
      "(monitor(server,M),catch((server_yield(42,M,_,[timeout(0),on_timeout(throw(original))]),fail),original,true))",
      "(monitor(server,M),once(server_yield(42,M,first,[timeout(0),on_timeout(member(first,[first,second]))])))"
    ]) {
      const before=host.cleaned.length;
      check(await succeeds(goal),"compatibility wait outcome preserved");
      check(host.cleaned.length===before+1 && host.swiWasmActorMonitors.length===1,"compatibility cleanup after wait");
    }
    global.self.swiWasmActorSend=()=>Promise.reject(new Error("original_send"));
    const before=host.cleaned.length;
    global.self.serverTestErrorMessage=error=>error.message;
    check(await succeeds("catch((server_promise(server,request,_,_),fail),E,(M := serverTestErrorMessage(#E), M == original_send))"),"compatibility original send exception propagates");
    check(host.cleaned.length===before+1 && host.swiWasmActorMonitors.length===1,"compatibility setup exception cleanup");
    global.self.swiWasmActorSend=(pid,text)=>{
      const ref=/,(\d{10}),request\)$/.exec(text)[1];
      queue.push(ref+"-ok");
      return Promise.resolve(true);
    };
    check(await succeeds("server_request(server,request,ok,[])"),"compatibility successful request returns its reply");
    check(host.cleaned.length===before+2 && host.swiWasmActorMonitors.length===1,"compatibility successful reply cleanup");
  },
  async compatibility_rpc_and_yield(W, check) {
    const body = runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source = Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const engine = await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
    engine.FS.writeFile("/compatibility.pl",source);
    check(!!engine.prolog.query("use_module('/compatibility.pl')").once(), "compatibility runtime loads");
    const offsets = [];
    global.self.encodeURIComponent = encodeURIComponent;
    global.self.swiRpcGetAsync = url => {
      offsets.push(Number(/offset=(\d+)/.exec(url)[1]));
      return Promise.resolve(offsets.length===1 ? "success([v(a),v(b)],true)" : "success([v(c)],false)");
    };
    // Call the paging predicate directly to isolate paging from URL/source setup.
    async function succeeds(goal) {
      let count = 0;
      await engine.prolog.forEach(goal,()=>{count++;});
      return count === 1;
    }
    check(await succeeds("findall(X,swi_wasm_actor_bridge:web_rpc_page(v(X),0,5,'https://example.org',p,'v(X)',[],-1,false,-1,''),[a,b,c])"),"compatibility paging retains short-page answers");
    check(JSON.stringify(offsets)==="[0,2]","compatibility paging uses actual length: "+offsets);
    global.self.swiPromiseStart = () => "1234567891";
    global.self.swiPromiseClaim = () => "test_collector";
    global.self.swiPromiseCommit = () => "committed";
    global.self.swiPromiseRelease = () => true;
    global.self.swiResolveRpcBase = () => "https://example.org";
    check(await succeeds("promise('https://example.org',p,1234567891)"),"compatibility promise reference converts from JavaScript atom");
    global.self.swiPromiseWait = () => Promise.resolve(null);
    check(await succeeds("yield(1234567891,timeout,[timeout(0)])"),"compatibility default timeout answer");
    check(await succeeds("yield(1234567891,R,[timeout(0),on_timeout(R=custom)]),R=custom"),"compatibility callback binds answer");
    check(await succeeds("catch((yield(1234567891,_,[timeout(0),on_timeout(fail)]),fail),error(timeout_callback_failed(1234567891),_),true)"),"compatibility failing callback errors");
    global.self.swiPromiseWait = () => Promise.resolve("missing_promise");
    check(await succeeds("catch((yield(42,_),fail),error(existence_error(promise,42),_),true)"),"compatibility missing reference rejected");
    global.self.swiPromiseWait = () => Promise.resolve("error(rpc_error(fetch_failed)).");
    check(await succeeds("yield(1234567891,error(rpc_error(fetch_failed)))"),"compatibility failure is an answer term");
    // Both generated collectors must keep the same rules. Worker scenarios below
    // exercise those rules against real selective receive and cleanup requests.
    const workerText = fs.readFileSync(path.join(ROOT,"web/swi_wasm_actor_worker.js"),"utf8");
    const collectorLines = workerText.split("\n").filter(x=>/^      \"/.test(x)).map(x=>{try{return JSON.parse(x.trim().replace(/,$/,""));}catch(_){return "";}}).join("\n");
    const block = text => text.slice(text.indexOf("parallel(QualifiedGoals) :-"),text.indexOf("worker_drain(Pid) :-")).replace(/(?:swiWasm|actor)WorkerScope/g,"WorkerScope").replace(/actor_await/g,"await");
    check(block(source)===block(collectorLines),"compatibility and worker collector implementations agree");
  },
  async rpc_short_pages(W, check) {
    const offsets = [];
    W.control.reply = m => {
      if (m.action !== "rpc") return {result:true};
      offsets.push(m.offset);
      return {result: offsets.length === 1 ? "success([v(a),v(b)],true)" : "success([v(c)],false)"};
    };
    await startToplevel(W);
    deliver(W, "'$call'(findall(X,rpc('https://example.org',p(X),[limit(5)]),Xs),[template(Xs)])");
    const m = await nSends(W, 1);
    check(/\[\[a,b,c\]\],false\)/.test(m[0] || ""), "all answers survive a short page: " + m[0]);
    check(JSON.stringify(offsets) === "[0,2]", "offset follows actual page length: " + offsets);
  },
  async promise_timeout_retry_and_callback(W, check) {
    W.control.hold = ["rpc"];
    await startToplevel(W);
    deliver(W, "'$call'((promise('https://example.org',p,Ref),assertz(user:saved_ref(Ref)),yield(Ref,R,[timeout(0)])),[template(R)])");
    const m = await nSends(W, 1);
    check(/\[timeout\],false\)/.test(m[0] || ""), "default wait answer is timeout: " + m[0]);
    deliver(W, "'$call'((user:saved_ref(Ref),yield(Ref,R,[timeout(0),on_timeout(R=custom)])),[template(R)])");
    const m2 = await nSends(W, 2);
    check(/\[custom\],false\)/.test(m2[1] || ""), "callback can bind the answer: " + m2[1]);
    deliver(W, "'$call'((user:saved_ref(Ref),catch(yield(Ref,_,[timeout(0),on_timeout(fail)]),E,true)),[template(E)])");
    const m3 = await nSends(W, 3);
    check(/timeout_callback_failed/.test(m3[2] || ""), "failing callback reports an error: " + m3[2]);
    const request = W.control.held.shift();
    W.S.onmessage({data:{command:"reply",id:request.id,ok:true,result:"success([p],false)"}});
    deliver(W, "'$call'((user:saved_ref(Ref),yield(Ref,R)),[template(R)])");
    const m4 = await nSends(W, 4);
    check(/success\(\[p\],false\)/.test(m4[3] || ""), "retry collects the original promise: " + m4[3]);
    deliver(W, "'$call'((user:saved_ref(Ref),catch(yield(Ref,_),E,true)),[template(E)])");
    const m5 = await nSends(W, 5);
    check(/existence_error\(promise,/.test(m5[4] || ""), "consumed reference is rejected: " + m5[4]);
  },
  async promise_error_answer_and_invalid_refs(W, check) {
    W.control.reply = m => m.action === "rpc" ? {ok:false,error:'network "failure"'} : {result:true};
    await startToplevel(W);
    deliver(W, "'$call'((promise('https://example.org',p,Ref),yield(Ref,R)),[template(R)])");
    const m = await nSends(W, 1);
    check(/\[error\(rpc_error\(/.test(m[0] || ""), "transport failure is an answer term: " + m[0]);
    deliver(W, "'$call'(catch(yield(42,_),E,true),[template(E)])");
    deliver(W, "'$call'(catch(yield(bogus,_),E,true),[template(E)])");
    const all = await nSends(W, 3);
    check(/existence_error\(promise,42\)/.test(all[1] || ""), "unknown reference rejected: " + all[1]);
    check(/type_error\(integer,bogus\)/.test(all[2] || ""), "noninteger reference rejected: " + all[2]);
  },
  async first_solution_reply_mismatch_consumed(W, check) {
    installCleanupReplies(W);
    await startToplevel(W);
    deliver(W, "'$call'((self(S),send(S,worker-wrong),(swi_wasm_actor_bridge:wait_first([worker],wanted,continue,stop)->R=unexpected;R=mismatch),receive({worker-_ -> Left=leftover},[timeout(0),on_timeout(Left=empty)])),[template(R-Left)])");
    const m = await nSends(W, 1);
    check(/\[-\(mismatch,empty\)\],false\)/.test(m[m.length-1] || ""), "reply selected and workers cleaned before output mismatch: " + m.join(" | "));
    check(W.posted.some(x=>x.action==="exit"), "cleanup requested before failure");
  },
  async server_yield_reply_mismatch_consumed(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((self(S),send(S,42-wrong),(server_yield(42,wanted)->R=unexpected;R=mismatch),receive({42-_ -> Left=leftover},[timeout(0),on_timeout(Left=empty)])),[template(R-Left)])");
    const m = await nSends(W, 1);
    check(/\[-\(mismatch,empty\)\],false\)/.test(m[m.length-1] || ""), "server reply consumed before mismatch: " + m.join(" | "));
  },
  async worker_exit_policy(W, check) {
    installCleanupReplies(W);
    await startToplevel(W);
    deliver(W, "'$call'((self(S),send(S,down(worker,r,killed)),catch(swi_wasm_actor_bridge:wait_first([worker],_,continue,stop),E,true)),[template(E)])");
    const m = await nSends(W, 1);
    check(/worker_exit\(worker,killed\)/.test(m[m.length-1] || ""), "unexplained first-solution exit is an error: " + m.join(" | "));
    deliver(W, "'$call'((self(S),send(S,down(worker,r,killed)),send(S,other-ok),swi_wasm_actor_bridge:wait_first([worker,other],R,continue,continue)),[template(R)])");
    const n = W.sends.length;
    await until(()=>messages(W).some(x=>/\[ok\],false\)/.test(x)));
    check(messages(W).some(x=>/\[ok\],false\)/.test(x)), "on_error(continue) accepts a later winner: " + messages(W).slice(n-1).join(" | "));
    deliver(W, "'$call'((self(S),send(S,down(worker,r,true)),catch(swi_wasm_actor_bridge:par_yield([worker],worker,_),E,true)),[template(E)])");
    await until(()=>messages(W).some(x=>/worker_exit\(worker,true\)/.test(x)));
    check(messages(W).some(x=>/worker_exit\(worker,true\)/.test(x)), "normal exit without an answer is an error");
    deliver(W, "'$call'((self(S),send(S,down(worker,r,exception(original))),catch(swi_wasm_actor_bridge:wait_first([worker],_,continue,stop),E,true)),[template(E)])");
    await until(()=>messages(W).some(x=>/\[original\],false\)/.test(x)));
    check(messages(W).some(x=>/\[original\],false\)/.test(x)), "worker exceptions preserve their original term");
  },
  async parallel_out_of_order_and_post_answer_exit(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((self(S),send(S,later-[b]),send(S,down(later,r,true)),send(S,first-[a]),send(S,down(first,r,killed)),swi_wasm_actor_bridge:par_yield([first,later],first,A),swi_wasm_actor_bridge:par_yield([first,later],later,B)),[template(A-B)])");
    await until(()=>messages(W).some(x=>/\[-\(\[a\],\[b\]\)\],false\)/.test(x)));
    check(messages(W).some(x=>/\[-\(\[a\],\[b\]\)\],false\)/.test(x)), "later normal down deferred; accepted result survives termination reason: " + messages(W).join(" | "));
  },
  async paging(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'(member(X,[a,b,c]),[template(X),limit(2)])");
    deliver(W, "'$next'([])");
    const m = await nSends(W, 2);
    check(m[0] === "success(@(" + PID + ",localhost),[a,b],true)", "first page, canonical text: " + m[0]);
    check(m[1] === "success(@(" + PID + ",localhost),[c],false)", "second page: " + m[1]);
  },
  async stale_next_before_call_is_discarded(W, check) {
    await startToplevel(W);
    deliver(W, "'$next'([])");
    deliver(W, "'$stop'");
    await sleep(200);
    deliver(W, "'$call'(member(X,[a,b]),[template(X),limit(1)])");
    const m = await nSends(W, 1);
    await sleep(300);
    check(messages(W).length === 1 && /\[a\],true\)$/.test(m[0]), "earlier next/stop not applied: " + messages(W).join(" | "));
  },
  async abort_in_s3_is_acknowledged(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'(member(X,[a,b,c]),[template(X),limit(1)])");
    await nSends(W, 1);
    abort(W);
    await nSends(W, 2);
    deliver(W, "'$call'(Y = ok,[template(Y)])");
    const m = await nSends(W, 3);
    check(m[1] === "abort(" + QPID + ")", "acknowledgement follows the answers: " + m[1]);
    check(/success\(.*\[ok\],false\)/.test(m[2] || ""), "toplevel accepts a new call: " + m[2]);
  },
  async abort_in_s2_is_acknowledged(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((repeat,fail),[])");
    await sleep(300);
    abort(W);
    await nSends(W, 1);
    deliver(W, "'$call'(Y = ok,[template(Y)])");
    const m = await nSends(W, 2);
    check(m[0] === "abort(" + QPID + ")", "running goal aborted and acknowledged: " + m[0]);
    check(/\[ok\],false\)/.test(m[1] || ""), "then a new call: " + m[1]);
  },
  async abort_in_s1_is_acknowledged_and_changes_nothing(W, check) {
    await startToplevel(W);
    abort(W);
    await nSends(W, 1);
    deliver(W, "'$call'(Y = ok,[template(Y)])");
    const m = await nSends(W, 2);
    check(m[0] === "abort(" + QPID + ")", "idle abort is acknowledged: " + m[0]);
    check(/\[ok\],false\)/.test(m[1] || ""), "toplevel stays idle and serves the next call: " + m[1]);
  },
  async throw_none_is_an_error(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'(throw(none),[template(x),limit(5)])");
    deliver(W, "'$call'((member(X,[1,2]), (X == 2 -> throw(none) ; true)),[template(X),limit(5)])");
    await nSends(W, 2);
    deliver(W, "'$next'([])");
    const m = await nSends(W, 3);
    check(/^error\(.*,none\)$/.test(m[0]), "throw(none) is an error, not failure: " + m[0]);
    check(/\[1\],true\)$/.test(m[1] || ""), "solution first: " + m[1]);
    check(/^error\(.*,none\)$/.test(m[2] || ""), "then the error: " + m[2]);
  },
  async abort_ends_one_shot_toplevel(W, check) {
    await startToplevel(W, "ptcp_options(false, infinite, infinite)");
    deliver(W, "'$call'((repeat,fail),[])");
    await sleep(300);
    abort(W);
    await nSends(W, 1);
    await until(function() { return done(W).length > 0; });
    check(messages(W)[0] === "abort(" + QPID + ")", "acknowledged");
    check(done(W).length === 1, "one-shot toplevel ended");
  },
  async stale_next_after_stop_is_discarded(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'(member(X,[a,b,c]),[template(X),limit(1)])");
    await nSends(W, 1);
    deliver(W, "'$stop'");
    await sleep(100);
    deliver(W, "'$next'([])");
    await sleep(100);
    deliver(W, "'$call'(member(X,[x,y]),[template(X),limit(1)])");
    const m = await nSends(W, 2);
    await sleep(300);
    check(messages(W).length === 2 && /\[x\],true\)/.test(m[1]), "stale next not applied: " + messages(W).join(" | "));
  },
  async partial_page_precedes_error(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((member(X,[1,2,bad]), Y is X+1),[template(Y),limit(5)])");
    await nSends(W, 1);
    deliver(W, "'$next'([])");
    const m = await nSends(W, 2);
    check(/\[2,3\],true\)$/.test(m[0]), "solutions first: " + m[0]);
    check(/^error\(.*type_error/.test(m[1] || ""), "then the error: " + m[1]);
  },
  async constrained_answer_is_rejected(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'(dif(X,a),[template(X)])");
    deliver(W, "'$call'((dif(X,a), X = b),[template(X)])");
    const m = await nSends(W, 2);
    check(/representation_error\(constraints\)/.test(m[0]), "constrained answer: " + m[0]);
    check(/\[b\],false\)$/.test(m[1] || ""), "bound variable is fine: " + m[1]);
  },
  async double_quotes_are_strings(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((X = \"ab\", string(X), Y = f('$VAR'(1), 'a b')),[template(X-Y)])");
    const m = await nSends(W, 1);
    check(m[0] === "success(@(" + PID + ",localhost),[-(\"ab\",f('$VAR'(1),'a b'))],false)", "strings and '$VAR' survive: " + m[0]);
  },
  async time_limit_reports_error_without_ack(W, check) {
    await startToplevel(W, "ptcp_options(true, 0.3, infinite)");
    deliver(W, "'$call'((repeat,fail),[])");
    await nSends(W, 1, 3000);
    deliver(W, "'$call'(Y = ok,[template(Y)])");
    const m = await nSends(W, 2);
    check(/resource_error\(time\)/.test(m[0]), "time error: " + m[0]);
    check(/\[ok\],false\)/.test(m[1] || ""), "no acknowledgement, new call served: " + m[1]);
  },
  async time_limit_interrupts_blocked_goal(W, check) {
    await startToplevel(W, "ptcp_options(true, 0.3, infinite)");
    deliver(W, "'$call'(receive({never -> true}),[])");
    await nSends(W, 1, 3000);
    deliver(W, "'$call'(Y = ok,[template(Y)])");
    const m = await nSends(W, 2);
    check(/resource_error\(time\)/.test(m[0]), "time error while blocked in receive: " + m[0]);
    check(/\[ok\],false\)/.test(m[1] || ""), "then a new call: " + m[1]);
  },
  async compiled_receive_fifo(W, check) {
    W.S.onmessage({data:{command:"start",pid:PID,behaviourSource,
      source: `loop(0) :- !.
loop(N) :- receive({step if N>0 -> M is N-1, loop(M)}).
timed :- receive({step -> true},[timeout(1),on_timeout(fail)]).
run :- clause(loop(_),(receive({(_ if _ -> Tag=1)}),_)), var(Tag),
       clause(timed,(receive({(_ -> T=1)},[on_timeout(T=timeout),timeout(1)]),_)), var(T),
       self(S), S ! keep(1), S ! keep(2), S ! step, loop(1),
       receive({keep(X) if X>1 -> true},[timeout(1),on_timeout(fail)]),
       receive({keep(Y) -> true}), X=2,Y=1, ` + CLIENT + `@localhost ! fifo_ok.`,
      goal:'run'}});
    const m=await nSends(W,1,8000);
    check(m[0]==='fifo_ok','compiled guarded receive preserves skipped messages: '+m[0]);
  },
  async guard_error_is_a_non_match(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((self(S), S ! a, receive({M if (M == a -> throw(oops) ; true) -> R = first}, [timeout(0.2), on_timeout(R = timeout)]), receive({a -> R2 = kept})),[template(R-R2)])");
    const m = await nSends(W, 1);
    check(/\[-\(timeout,kept\)\],false\)$/.test(m[0]), "message survives a failing guard: " + m[0]);
  },
  async guard_control_exception_propagates(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'((self(S), S ! a, catch(receive({M if throw('$ptcp_time_limit') -> true}), '$ptcp_time_limit', true), receive({a -> R = kept})),[template(R)])");
    const m = await nSends(W, 1);
    check(/\[kept\],false\)$/.test(m[0]), "control exception propagates, message kept: " + m[0]);
  },
  async abort_during_rpc_wait(W, check) {
    await startToplevel(W);
    W.control.hold = ["rpc"];
    deliver(W, "'$call'(rpc('https://example.org', p(X)),[template(X)])");
    check(await until(() => W.control.held.length > 0), "RPC request is pending");
    abort(W);
    await nSends(W, 1);
    deliver(W, "'$call'(Y=ok,[template(Y)])");
    const m = await nSends(W, 2);
    check(/^abort\(/.test(m[0] || "") && /\[ok\],false\)/.test(m[1] || ""), "abort cancels RPC and next call survives");
  },
  async abort_during_input_wait(W, check) {
    await startToplevel(W);
    W.control.hold = ["input"];
    deliver(W, "'$call'((P := actorInput(\"|:\"), swi_wasm_actor_bridge:actor_await(P,X)),[template(X)])");
    check(await until(() => W.control.held.length > 0), "input request is pending");
    abort(W);
    await nSends(W, 1);
    deliver(W, "'$call'(Y=ok,[template(Y)])");
    const m = await nSends(W, 2);
    check(/^abort\(/.test(m[0] || "") && /\[ok\],false\)/.test(m[1] || ""), "input cancels and next call survives");
  },
  async abort_during_send_wait(W, check) {
    await startToplevel(W);
    W.control.hold = ["send"];
    deliver(W, "'$call'(send(9999999999@localhost, payload),[])");
    check(await until(() => W.control.held.length > 0), "send request is pending");
    W.control.hold = [];
    abort(W);
    await nSends(W, 2);
    deliver(W, "'$call'(Y=ok,[template(Y)])");
    const m = await nSends(W, 3);
    check(/^abort\(/.test(m[1] || "") && /\[ok\],false\)/.test(m[2] || ""), "send wait cancels and next call survives");
  },
  async second_abort_during_acknowledgement(W, check) {
    await startToplevel(W);
    W.control.hold = ["send"];
    abort(W);
    await until(() => W.control.held.length === 1);
    abort(W);
    W.control.hold = [];
    const ack = W.control.held.shift();
    W.S.onmessage({data:{command:"reply",id:ack.id,ok:true,result:true}});
    await nSends(W, 2);
    deliver(W, "'$call'(Y=ok,[template(Y)])");
    const m = await nSends(W, 3);
    check(m.filter(x => /^abort\(/.test(x)).length === 2, "both aborts acknowledged");
    check(/\[ok\],false\)/.test(m[2] || ""), "persistent toplevel still responds");
  },
  async application_interrupt_atom_is_data(W, check) {
    await startToplevel(W);
    deliver(W, "'$call'(receive({X -> true}),[template(X)])");
    await sleep(100);
    deliver(W, "'$wasm_interrupt'");
    const m = await nSends(W, 1);
    check(/success\(.*\['\$wasm_interrupt'\],false\)/.test(m[0] || ""), "reserved-looking atom is ordinary data: " + m[0]);
  },
  async abort_during_time_limit_report(W, check) {
    await startToplevel(W, "ptcp_options(true, 0.15, infinite)");
    W.control.hold = ["send"];
    deliver(W, "'$call'(receive({never -> true}),[])");
    check(await until(() => W.control.held.length > 0), "time limit report is pending");
    abort(W);
    W.control.hold = [];
    const report = W.control.held.shift();
    W.S.onmessage({data:{command:"reply",id:report.id,ok:true,result:true}});
    const m = await nSends(W, 2);
    check(/resource_error\(time\)/.test(m[0] || "") && /^abort\(/.test(m[1] || ""), "time report and abort acknowledgement both delivered");
  },
  async exit_first_reason_wins(W, check) {
    await startActor(W, "(catch(exit(first), _, true), exit(second))");
    await until(function() { return done(W).length > 0; });
    check(done(W).length === 1 && done(W)[0].reason === "first", "first reason: " + JSON.stringify(done(W)));
  }

};

// Real example documents, engine, coordinator and child Workers. A chart may
// await child creation during its initial macrostep, before it reports ready.
async function statechartExampleContract(W,check,file,expected) {
  const host=scopedWorkerCoordinator(W),output=[],events=[];
  // These examples address their children by ordinary registered names.
  global.localizeSwiWasmPid=host.resolveSwiWasmActorTarget;
  host.resolveSwiWasmActorTarget=workbenchMethod('resolveSwiWasmActorTarget','swiWasmActorListText');
  host.emitSwiWasmOutput=text=>output.push(String(text));
  host.handleSwiWasmTrace=()=>{};
  const handle=host.handleSwiWasmWorkerActorMessage;
  host.handleSwiWasmWorkerActorMessage=function(pid,event) {
    events.push({pid,...event.data});return handle.call(this,pid,event);
  };
  const run=statechartTestQuery(W);
  const xml=fs.readFileSync(path.join(process.env.STATECHART_EXAMPLES_DIR||path.join(ROOT,'tests/fixtures/statechart-examples'),file),'utf8');
  try {
    await startToplevel(W);
    const reply=await run("statechart_spawn(P,[src_text("+prologAtom(xml)+")]),assertz(user:example_chart(P))");
    check(/^success\(/.test(reply),'example starts successfully: '+reply);
    if(!/^success\(/.test(reply))return;
    const observed=await until(()=>expected.every(text=>output.includes(text)),10000);
    if(!observed)console.log('  diagnostic child output '+JSON.stringify(output));
    check(observed,'expected child output: '+expected.join(', '));
    const positions=expected.map(text=>output.indexOf(text));
    check(positions.every((position,i)=>position>=0&&(i===0||position>positions[i-1])),'answers retain their order');
    check(host.created.length>=2,'initial invocation constructs a real child Worker');
    const chart=host.created[0];
    check(events.some(e=>e.pid===chart&&e.type==='ready'),'chart reports readiness after initial invocation');
    const ready=events.findIndex(e=>e.pid===chart&&e.type==='ready');
    check(events.some((e,i)=>i<ready&&e.pid!==chart&&e.type==='ready'),'child readiness precedes parent readiness');
    if(file.startsWith('13 ')) {
      check(host.live().length===2,'ping-pong chart and child remain active');
      check(/^success\(/.test(await run('user:example_chart(P),statechart_halt(P,stopped,2)')),'active chart halts explicitly');
    }
    check(await until(()=>host.live().length===0,10000),'completion or halt reclaims the chart and its children');
    check(Object.keys(host.swiWasmActorNames).length===0,'owned child names are released');
    check(/^success\(/.test(await run('true')),'calling session remains usable');
  } finally {await host.stop();}
}

function prologAtom(text) {return "'"+text.replace(/\\/g,'\\\\').replace(/'/g,"''")+"'";}
function statechartTestQuery(W) {
  return async goal=>{
    const replies=()=>W.sends.filter(m=>m.to===CLIENT&&/^(success|failure|error)\(/.test(m.message));
    const before=replies().length;
    deliver(W,"'$call'(("+goal+"),[template(example_ok),limit(1)])");
    if(!await until(()=>replies().length>before,15000))throw Error('statechart query did not answer');
    return replies()[before].message;
  };
}

async function statechartStartupFailureContract(W,check) {
  const host=scopedWorkerCoordinator(W),events=[];
  host.handleSwiWasmTrace=()=>{};
  const handle=host.handleSwiWasmWorkerActorMessage;
  host.handleSwiWasmWorkerActorMessage=function(pid,event) {
    events.push({pid,...event.data});return handle.call(this,pid,event);
  };
  const run=statechartTestQuery(W);
  const xml='<statechart version="0.2" initial="s"><state id="s"><spawn type="statechart"><![CDATA[<invalid/>]]></spawn></state></statechart>';
  try {
    await startToplevel(W);
    const reply=await run('statechart_spawn(_,[src_text('+prologAtom(xml)+'),trace(false)])');
    check(/^error\(/.test(reply)&&reply.includes('statechart_startup_error'),'failed initial child rejects parent creation: '+reply);
    check(!events.some(e=>e.pid!==PID&&e.type==='ready'),'failed initialization never announces readiness');
    check(await until(()=>host.live().length===0,5000),'failed startup leaves no chart or child Worker');
    check(/^success\(/.test(await run('true')),'caller recovers after startup rejection');
  } finally {await host.stop();}
}

// Thin test-only entry point for the implementation-neutral baseline adapter.
// Assertions are supplied by trinity-conformance, not duplicated in this repo.
// Real engine + real coordinator: decimal statechart startup replies must not
// be hidden by mocks that already qualify the pid. Main mode keeps its singleton.
async function statechartMonitorContract(W,check,main) {
  const dummy=main?{S:{onmessage:()=>{}},control:{}}:W;
  const host=scopedWorkerCoordinator(dummy,main?"main":PID);
  host.loadSwiWasmAssetSource=()=>Promise.resolve(simpleChart);
  let engine,run;
  try {
    if(main) {
      const source=Function(runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0]).call({swiWasmBehaviourProlog:()=>behaviourSource});
      engine=await require(path.join(ROOT,"web/swipl-bundle.js"))({arguments:["-q","--nosignals"]});
      engine.FS.writeFile('/chart_monitor.pl',source);engine.prolog.query("use_module('/chart_monitor.pl')").once();
      check(await loadCompatibilityStatecharts(engine),'real singleton interpreter loaded');
      host.swiWasmActorMainMailbox=[];host.swiWasmActorMainWaiters=[];host.lastBindings={};
      host.deliverSwiWasmMainActorMessage=workbenchMethod("deliverSwiWasmMainActorMessage","deliverSwiWasmRemoteResult");
      host.receiveSwiWasmActorMessage=workbenchMethod("receiveSwiWasmActorMessage","cancelSwiWasmMainActorWaiters");
      dummy.S.onmessage=({data})=>{if(data.command==="deliver")host.deliverSwiWasmMainActorMessage(data.message);};
      host.swiWasmStatechartOwnsActorTraffic=()=>false;
      workbenchMethod("installSwiWasmActorBridge","randomSwiIdentity").call(host);
      global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
      global.self.swiResolveAssetUrl=uri=>uri;global.self.swiRpcGet=()=>simpleChart;
      run=async goal=>{let n=0;await engine.prolog.forEach(goal,()=>n++);return n===1;};
    } else {
      await startToplevel(W);
      const replies=()=>W.sends.filter(m=>m.to===CLIENT&&/^(success|failure|error)\(/.test(m.message)).map(m=>m.message);
      run=async goal=>{const before=replies().length;deliver(W,"'$call'(("+goal+"),[template(chart_test_ok),limit(1)])");
        if(!await until(()=>replies().length>before,10000))throw Error('chart monitor query did not answer');
        const reply=replies()[before];if(!/^success\(/.test(reply))console.log('  diagnostic '+reply);return /^success\(/.test(reply);};
    }
    const chart="src_text('"+simpleChart+"'),trace(false)";
    check(await run("spawn(receive({stop->true}),U,[link(false)]),monitor(U,UR),assertz(user:chart_unrelated(U,UR))"),'unrelated actor/monitor established');
    for(const kind of ["text","uri"]) for(const named of [false,true]) {
      const source=kind==="text"?chart:"src_uri('https://example.org/chart.xml'),trace(false)";
      const opts="["+source+(named?",name(monitored_chart)":"")+",monitor(true)]";
      check(await run("statechart_spawn(P,"+opts+"),"+(main?"P==statechart":"P=_@localhost")+",statechart_halt(P,stopped),receive({down(P,P,true)->true},[timeout(2),on_timeout(throw(missing_spawn_down))]),\\+receive({down(P,P,_)->true},[timeout(0),on_timeout(fail)])"),
        kind+' '+(named?'named':'unnamed')+' exact spawn reference delivered once');
    }
    check(await run("statechart_spawn(P,["+chart+"]),monitor(P,R),\\+receive({down(_,R,no_process)->true},[timeout(0),on_timeout(fail)]),statechart_halt(P,stopped),receive({down(P,R,true)->true},[timeout(2),on_timeout(throw(missing_explicit_down))])"),'same-query explicit monitor sees a live chart and exact termination');
    check(await run("statechart_spawn(P,["+chart+",monitor(false)]),statechart_halt(P,stopped),\\+receive({down(P,P,_)->true},[timeout(0),on_timeout(fail)])"),'monitor(false) does not install a spawn monitor');
    check(await run("statechart_spawn(P,["+chart+"]),monitor(P,R),demonitor(R,[flush]),statechart_halt(P,stopped),\\+receive({down(_,R,_)->true},[timeout(0),on_timeout(fail)])"),'withdrawn explicit monitor receives no termination');
    if(main) {
      check(await run("statechart_spawn(P,["+chart+",monitor(true)]),statechart_halt(P,stopped),statechart_halt(P,stopped),receive({down(P,P,true)->true},[timeout(2)]),\\+receive({down(P,P,_)->true},[timeout(0),on_timeout(fail)])"),'repeated halt does not duplicate termination');
      check(await run("statechart_spawn(P,[src_text('<statechart version=\"0.2\" initial=\"s\"><state id=\"s\"><go on=\"finish\" to=\"done\"/></state><final id=\"done\"/></statechart>'),trace(false),monitor(true)]),P!finish,receive({down(P,P,true)->true},[timeout(2),on_timeout(throw(missing_final_down))])"),'final state reached by same-query send notifies monitors');
      check(await run("statechart_spawn(P,[src_text('<statechart version=\"0.2\" initial=\"done\"><final id=\"done\"/></statechart>'),trace(false),monitor(true)]),receive({down(P,P,true)->true},[timeout(2),on_timeout(throw(missing_early_down))])"),'initial completion preserves normal termination for late spawn monitor');
      check(await run("statechart_spawn(Parent,["+chart+"]),statechart_spawn(Child,["+chart+",monitor(true)]),Child=_@localhost,exit(Child,kill),receive({down(Child,Child,kill)->true},[timeout(2)]),statechart_halt(Parent,stopped)"),'secondary Worker chart uses canonical pid and complete monitor reference');
      check(await run("statechart_spawn(P,["+chart+",monitor(true)]),statechart_wasm:statechart_stop,assertz(user:chart_stopped(P))"),'direct stop fixture created');
      host.syncSwiWasmStatechartStatus(engine.prolog);host.syncSwiWasmStatechartStatus(engine.prolog);
      check(await run("retract(user:chart_stopped(P)),receive({down(P,P,true)->true},[timeout(2)]),\\+receive({down(P,P,_)->true},[timeout(0),on_timeout(fail)])"),'status synchronization retires monitors once');
    }
    check(host.swiWasmActorMonitors.length===1,'only unrelated monitor remains after chart retirement');
    check(await run("retract(user:chart_unrelated(U,UR)),U!stop,receive({down(U,UR,true)->true},[timeout(2),on_timeout(throw(missing_unrelated_down))])"),'unrelated monitor still delivers exact reference');
    check(host.swiWasmActorMonitors.length===0,'all fixture monitors retired');
  } finally {if(main&&engine)try{await engine.prolog.forEach('statechart_wasm:statechart_stop',()=>{});}catch(_){}await host.stop();}
}

async function runExternalContractCases(mode, cases) {
  const W=bootWorker();let host,engine,run;
  if(mode==='worker') {
    host=scopedWorkerCoordinator(W);await startToplevel(W);
    run=async goal=>{
      const replies=()=>W.sends.filter(m=>m.to===CLIENT&&/^(success|failure|error)\(/.test(m.message)).map(m=>m.message);
      const before=replies().length;
      deliver(W,"'$call'(("+goal+",BaselineResult=passed),[template(BaselineResult),limit(1)])");
      if(!await until(()=>replies().length>before,20000))throw new Error('query did not answer');
      const reply=replies()[before];
      if(!/\[passed\],false\)/.test(reply))throw new Error(reply);
      return reply;
    };
  } else {
    const body=runtimeSource.split("swiWasmRpcProlog: function() {")[1].split("\n          },")[0];
    const source=Function(body).call({swiWasmBehaviourProlog:()=>behaviourSource});
    const dummy={S:{onmessage:()=>{}},control:{}};
    host=scopedWorkerCoordinator(dummy,'main');
    engine=await require(path.join(ROOT,'web/swipl-bundle.js'))({arguments:['-q','--nosignals']});
    engine.FS.writeFile('/baseline_compat.pl',source);engine.prolog.query("use_module('/baseline_compat.pl')").once();
    host.swiWasmActorMainMailbox=[];host.swiWasmActorMainWaiters=[];
    host.deliverSwiWasmMainActorMessage=workbenchMethod('deliverSwiWasmMainActorMessage','deliverSwiWasmRemoteResult');
    host.receiveSwiWasmActorMessage=workbenchMethod('receiveSwiWasmActorMessage','cancelSwiWasmMainActorWaiters');
    dummy.S.onmessage=({data})=>{if(data.command==='deliver')host.deliverSwiWasmMainActorMessage(data.message);};
    host.swiWasmStatechartOwnsActorTraffic=()=>false;
    workbenchMethod('installSwiWasmActorBridge','randomSwiIdentity').call(host);
    global.self.swiWasmBehaviourSource=()=>behaviourSource;
    global.self.setTimeout=setTimeout;global.self.clearTimeout=clearTimeout;
    run=async goal=>{let count=0;await engine.prolog.forEach(goal,()=>count++);
      if(count!==1)throw new Error('expected one solution, observed '+count);return {solutions:count};};
  }
  const results=[];
  try {
    for(const c of cases) {
      const t=Date.now();let row={id:c.id,title:c.title};
      try {row.observation=await run(c.goal);row.status='pass';}
      catch(e) {row.status='fail';row.detail=String(e&&e.message||e);}
      row.duration_ms=Date.now()-t;results.push(row);
    }
  } finally {await host.stop();}
  return results;
}
module.exports={runExternalContractCases};

// ------------------------------------------------------------------- runner

async function runOne(name) {
  const W = bootWorker();
  let failures = 0;
  const check = function(cond, label) {
    if (!cond) failures++;
    console.log((cond ? "  ok   " : "  FAIL ") + name + ": " + label);
  };
  await scenarios[name](W, check);
  W.sends.filter(s => /^abort\(/.test(s.message)).forEach(s =>
    check(s.to === CLIENT, "abort recipient is routable: " + s.to));
  return failures;
}


if (testHost && testHost.cases) Object.assign(scenarios,testHost.cases({CLIENT,NATIVE_ROOT,PID,QPID,ROOT,WASM_DIR,abort,asynchronousAnswerContract,behaviourBody,behaviourSource,behaviourWarningContract,booleanLanguageCases,directiveFailureContract,bootWorker,childSpecContract,clientOptionCases,compatibilityClientHarness,deliver,done,fs,installCleanupReplies,installServerMonitorCoordinator,invalidChildSpecs,invalidClientGoal,invalidSpawnGoal,invalidWrapperGoal,isolatedPromiseEngine,loadCompatibilityStatecharts,mainOutputOrdering,messages,nSends,namedCreationContract,path,portableMain,portableTextCases,portableWorker,promiseEngineIsolationContract,remoteAliasCleanupContract,remoteNamedCreationContract,remoteNamingPeer,remoteSynchronousContract,remoteSynchronousInterruptProbe,remoteSynchronousPeer,runExternalContractCases,runOne,runtime,runtimeSource,scopedWorkerCoordinator,serverMonitorCoordinator,shutdownInterruptProbe,shutdownProbeSource,simpleChart,sleep,spawnOptionCases,spawnOptionMainHarness,spawnOptionWorkerReplies,spawnSync,startActor,startToplevel,startupFaultSource,statechartMonitorContract,supervisorExhaustionContract,supervisorHaltContract,supervisorHaltInterruptProbe,supervisorNotificationContract,supervisorOrderContract,supervisorRestartContract,supervisorRestartPolicyContract,supervisorShutdownContract,supervisorStartupContract,supervisorWaitContract,supervisorWaitInterruptProbe,synchronousToplevelContract,synchronousWaitInterruptProbe,until,uriLanguageCases,validSpawnOptions,workbenchMethod,wrapperCall,wrapperKinds,wrapperOptionCases,wrapperSetup,wrapperWorkerReplies}));

if (require.main === module && process.argv[2]) {
  runOne(process.argv[2]).then(function(failures) {
    process.exit(failures ? 1 : 0);
  }, function(error) {
    console.log("  FAIL " + process.argv[2] + ": " + (error && error.stack || error));
    process.exit(1);
  });
} else if (require.main === module) {
  let failed = 0;
  if (!NATIVE_ROOT) console.log("Native serialization integration not selected (set TRINITY_PINNED_SWI_ROOT and SWIPL to include it)");
  Object.keys(scenarios).filter(name => NATIVE_ROOT || name !== 'remote_monitor_reference_wire').forEach(function(name) {
    const r = spawnSync(process.execPath, [__filename, name], { encoding: "utf8", timeout: 60000 });
    const lines = (r.stdout || "").split("\n").filter(function(l) { return /^  (ok|FAIL) /.test(l); });
    lines.forEach(function(l) { console.log(l); });
    if (r.status !== 0 || lines.length === 0) {
      failed++;
      console.log("  FAIL " + name + ": child exit=" + r.status + " signal=" + r.signal +
        (r.error ? " " + r.error.message : "") + (r.stderr ? "\n" + r.stderr.trim() : ""));
    }
  });
  console.log(failed ? failed + " scenario(s) failed" : "all scenarios passed");
  process.exit(failed ? 1 : 0);
}
