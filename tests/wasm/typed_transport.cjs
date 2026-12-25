// Run with Playwright, Chrome and SWI-Prolog installed:
// node tests/wasm/typed_transport.cjs ../swi-prolog-node
const {chromium} = require("playwright");
const {spawn} = require("node:child_process");
const {createInterface} = require("node:readline");
const {once} = require("node:events");
const assert = require("node:assert/strict");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");

const chart = '<statechart version="0.2" initial="s"><state id="s">' +
  '<go on="probe(To,pair(S,L))" if="string(S),string_chars(S,L)">send(To,pair(S,L))</go>' +
  '</state></statechart>';
const wait = "receive({down(P,_,Why)->Why==V},[timeout(5),on_timeout(fail)])";
const cases = {
  source: '"ab"==[a,b],rpc(U,word(X),[src_text(\'word("ab").\')]),X==[a,b]',
  rpc: "rpc(U,X=V),X==V,rpc(U,atom_string(ab,Generated)),string(Generated)",
  promise: "promise(U,X=V,R,[template(pair(X,X))]),yield(R,success([A],_)),A==pair(V,V)",
  actor: "spawn(receive({echo(X)->exit(X)}),P,[node(U),monitor(true)]),send(P,echo(V)),"+wait,
  chart: `spawn((statechart_spawn(C,[src_text('${chart}'),trace(false)]),self(Me),
           receive({event(E)->send(C,probe(Me,E))}),
           receive({pair(A,B)->exit(pair(A,B))},[timeout(3),on_timeout(exit(missed))])),
           P,[node(U),monitor(true)]),send(P,event(V)),${wait}`
};

async function check(browser, peer, mode, language) {
  const page = await browser.newPage();
  // Load local runtime assets on a real loopback document. Both transports
  // go directly to the live actor node, including HTTP pagination.
  await page.route("**/*", route => {
    const name = new URL(route.request().url()).pathname;
    if (name === "/call") return route.continue();
    const file = name === "/wasm/sxml_schema.pl" ? "third_party/sxml_schema.pl" :
      "." + name.replace("/wasm/", "/prolog/web_prolog/wasm/");
    if (!/^\/(web|wasm)\/[\w./-]+\.(js|pl)$/.test(name)) return route.fulfill({status:404});
    return route.fulfill({path:path.join(root,file),
      contentType:name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/plain; charset=utf-8"});
  });
  await page.goto(peer+"/call?goal=true");
  await page.addScriptTag({url:"/web/swi_wasm_actor_worker.js"});
  await page.addScriptTag({url:"/web/vendor/swi-wasm-node.js"});
  await page.evaluate(async ({mode,language}) => {
    window.n = SwiWasmNode.create({mode, language, workerUrl:location.origin+"/web/swi_wasm_actor_worker.js",
      engineUrl:location.origin+"/web/swipl-bundle.js", prologBaseUrl:location.origin+"/wasm/",
      sharedDatabaseUrl:null});
    await n.open({source:'literal("ab").\nword --> "ab".'});
  },{mode,language});
  const expected = language === "swi" ? 'string(X),phrase(word,[97,98])' : 'X==[a,b],phrase(word,[a,b])';
  const query = 'literal(X), X="ab", '+expected;
  const result = await page.evaluate(q => n.query(q,{limit:1}),query);
  assert.equal(result.type,"success",mode+" "+language+" "+JSON.stringify(result));
  console.log("PASS",mode,language,"source, query and DCG");
  if (language === "swi") {
    const child = await page.evaluate(() => n.query(
      `spawn(test,P,[src_text('test :- exit("ab").'),monitor(true)]),receive({down(P,_,X)->string(X)},[timeout(4),on_timeout(fail)])`,{limit:1}));
    assert.equal(child.type,"success",mode+" child "+JSON.stringify(child));
    console.log("PASS",mode,"child source");
    await page.close();
    return;
  }
  for (const [name,goal] of Object.entries(cases)) {
    const query = `U='${peer}',atom_string('π😀',S),V=pair(S,[π,'😀']),once((${goal}))`;
    const result = await page.evaluate(q => n.query(q,{limit:1}),query);
    assert.equal(result.type,"success",mode+" "+name+" "+JSON.stringify(result));
    console.log("PASS",mode,name);
  }
  await page.close();
}

async function main() {
  const native = path.resolve(process.argv[2],"prolog");
  const boot = `use_module(library(socket)),use_module(library(web_prolog/node),[]),
    tcp_socket(S),tcp_bind(S,ip(127,0,0,1):Port),tcp_listen(S,32),
    node:node(Port,[tcp_socket(S),profile(actor),sandbox(blacklist),auth(open)]),
    writeln(Port),flush_output,thread_get_message(stop)`;
  const server = spawn(process.env.SWIPL || "swipl",["-q","-f","none","-p","library="+native,"-g",boot],
    {stdio:["ignore","pipe","inherit"]});
  let browser;
  try {
    const lines = createInterface({input:server.stdout});
    const [port] = await Promise.race([once(lines,"line"),once(server,"exit").then(()=>{throw Error("node failed")})]);
    assert.match(port,/^\d+$/);
    browser = await chromium.launch({channel:"chrome"});
    for (const mode of ["worker","main"]) {
      for (const language of ["portable","swi"]) await check(browser,"http://127.0.0.1:"+port,mode,language);
    }
  } finally {
    server.kill();
    if (browser) await browser.close();
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
