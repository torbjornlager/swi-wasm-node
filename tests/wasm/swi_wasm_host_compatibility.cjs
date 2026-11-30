// Run the actual pinned demonstrator adapters against this package's runtime.
// The demonstrator is a test-only input; applications never load these cases.
'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const root=path.resolve(__dirname,'../..');
const demo=path.resolve(process.argv[2]||'');
const pin=JSON.parse(fs.readFileSync(path.join(root,'dependencies/trinity-host.json'),'utf8'));
assert.equal(cp.execFileSync('git',['-C',demo,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),pin.revision,'Demonstrator compatibility input must match its recorded revision');
const inputs=['tests/wasm/swi_wasm_host_cases.cjs','tools/test-trinity-host.cjs','web/demonstrator.html','web/vendor/trinity-host.js'];
assert.equal(cp.execFileSync('git',['-C',demo,'status','--porcelain','--',...inputs],{encoding:'utf8'}).trim(),'','Do not test modified presenter inputs');
const host=path.join(demo,inputs[0]);
assert.deepEqual(Object.keys(require(host).cases({runtimeSource:''})),pin.scenarios,'Keep every demonstrator presenter scenario selected');
const env={...process.env,SWI_WASM_TEST_HOST:host,WP_WASM_SOURCE_DIR:path.join(root,'web/wasm')};
for(const scenario of pin.scenarios){
    const result=cp.spawnSync(process.execPath,[path.join(__dirname,'swi_wasm_contracts.js'),scenario],{env,stdio:'inherit',timeout:120000});
    assert.equal(result.status,0,'Demonstrator adapter failed: '+scenario);
}
const presenter=cp.spawnSync(process.execPath,[path.join(demo,'tools/test-trinity-host.cjs')],{env,stdio:'inherit',timeout:30000});
assert.equal(presenter.status,0,'Demonstrator host configuration/presenter integration');
console.log('All pinned Trinity demonstrator presenter and host compatibility checks passed.');
