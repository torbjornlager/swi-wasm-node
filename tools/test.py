#!/usr/bin/env python3
"""Test the packaged runtime. Native schema/wire comparison is explicit and optional."""
from pathlib import Path
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
import argparse,json,os,shutil,signal,subprocess,tempfile,time,sys
sys.dont_write_bytecode=True
from package_runtime import verify

def run(label,command,env,root,out):
    start=time.monotonic()
    with (out/(label+'.log')).open('w') as log:
        p=subprocess.Popen(command,cwd=root,env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
        try:code=p.wait(timeout=900)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid,signal.SIGTERM)
            try:p.wait(timeout=2)
            except subprocess.TimeoutExpired:os.killpg(p.pid,signal.SIGKILL);p.wait()
            code=124
    print(label,code,flush=True)
    return dict(label=label,command=command,exit_code=code,seconds=round(time.monotonic()-start,3))

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--package',type=Path,default=Path(__file__).resolve().parents[1]);p.add_argument('--report',type=Path,required=True);p.add_argument('--native-root',type=Path);p.add_argument('--swipl',default=os.environ.get('SWIPL'));p.add_argument('--javascript-only',action='store_true');p.add_argument('--host-module',type=Path);p.add_argument('--browser-executable',type=Path,help='Also run the public session API in real Chrome/Chromium (requires Playwright)');a=p.parse_args()
    root=a.package.resolve();manifest=verify(root);a.report.mkdir(parents=True,exist_ok=False)
    env=dict(os.environ);env.pop('TRINITY_PINNED_SWI_ROOT',None);env.pop('SWI_WASM_TEST_HOST',None)
    if a.host_module:env['SWI_WASM_TEST_HOST']=str(a.host_module.resolve())
    if a.native_root:
        native=a.native_root.resolve();head=subprocess.check_output(['git','-C',str(native),'rev-parse','HEAD'],text=True).strip()
        if head!=manifest['schema']['revision']:raise ValueError('test native checkout differs from package schema pin')
        env['TRINITY_PINNED_SWI_ROOT']=str(native)
    if a.swipl:env['SWIPL']=a.swipl
    node=shutil.which('node');assert node,'Node.js is required'
    rows=[]
    with tempfile.TemporaryDirectory(prefix='wasm-runtime-tests-') as temporary:
        wasm=Path(temporary)/'wasm';shutil.copytree(root/'web/wasm',wasm);shutil.copy2(root/'tests/fixtures/wasm/shared_db.pl',wasm/'shared_db.pl');env['WP_WASM_SOURCE_DIR']=str(wasm)
        plans=[('engine-version',[node,'tests/wasm/engine-version.cjs']),('worker-mailbox',[node,'tests/wasm/swi_wasm_actor_worker_smoke.js']),('standalone',[node,'tests/wasm/swi_wasm_standalone.js']),('actor-events',[node,'tests/wasm/swi_wasm_actor_events.js']),('semantic-contracts',[node,'tests/wasm/swi_wasm_contracts.js'])]
        if not a.javascript_only:
            plans.insert(0,('schema-equivalence',[sys.executable,'tools/check_statechart_wasm_equivalence.py','--wasm-dir',str(root/'web/wasm')]+(['--native-root',str(a.native_root.resolve())] if a.native_root else [])))
            if a.swipl:
                plans.insert(0,('statechart-unit',[a.swipl,'-f','none','-q','-p','browser_prolog='+str(wasm),'-s','tests/test_statechart_wasm.pl','-g','swi_wasm_statechart_tests:run','-t','halt']))
                plans.insert(1,('statechart-inspection',[a.swipl,'-f','none','-q','-p','browser_prolog='+str(wasm),'-s','tests/test_statechart_inspection.pl','-g','run_tests','-t','halt']))
        for label,command in plans:
            rows.append(run(label,command,env,root,a.report))
            (a.report/'results.json').write_text(json.dumps(dict(source=manifest['source'],native_integration=bool(a.native_root),host_integration=bool(env.get('SWI_WASM_TEST_HOST')),runs=rows),indent=2)+'\n')
    if a.browser_executable:
        class QuietHandler(SimpleHTTPRequestHandler):
            def log_message(self,*args):pass
        server=ThreadingHTTPServer(('127.0.0.1',0),partial(QuietHandler,directory=str(root/'web')))
        thread=Thread(target=server.serve_forever,daemon=True);thread.start()
        try:
            env['CHROME_PATH']=str(a.browser_executable.resolve())
            env['RUNTIME_URL']='http://127.0.0.1:'+str(server.server_port)+'/'
            env['LIBRARY_REPORT']=str(a.report/'standard-library-browser.json')
            rows.append(run('standard-library-browser',[node,'tests/wasm/swi_wasm_library_browser.cjs'],env,root,a.report))
            rows.append(run('session-api-browser',[node,'tests/wasm/swi_wasm_sessions_browser.cjs'],env,root,a.report))
            env['STATECHART_REPORT']=str(a.report/'statechart-examples-browser.json')
            rows.append(run('statechart-examples-browser',[node,'tests/wasm/swi_wasm_statechart_examples_browser.cjs'],env,root,a.report))
            env['CHART_HALT_REPORT']=str(a.report/'chart-halt-browser.json')
            rows.append(run('chart-halt-browser',[node,'tests/wasm/swi_wasm_chart_halt_browser.cjs'],env,root,a.report))
            env['LIBRARY_REPORT']=str(a.report/'selective-receive-browser.json')
            rows.append(run('selective-receive-browser',[node,'tests/wasm/swi_wasm_receive_browser.cjs'],env,root,a.report))
            env['LIBRARY_REPORT']=str(a.report/'receive-controls-browser.json')
            rows.append(run('receive-controls-browser',[node,'tests/wasm/swi_wasm_receive_controls_browser.cjs'],env,root,a.report))
            env['LIBRARY_REPORT']=str(a.report/'node-settings-browser.json')
            rows.append(run('node-settings-browser',[node,'tests/wasm/swi_wasm_node_settings_browser.cjs'],env,root,a.report))
            env['LIBRARY_REPORT']=str(a.report/'context-closure-browser.json')
            rows.append(run('context-closure-browser',[node,'tests/wasm/swi_wasm_context_closure_browser.cjs'],env,root,a.report))
            (a.report/'results.json').write_text(json.dumps(dict(source=manifest['source'],native_integration=bool(a.native_root),host_integration=bool(env.get('SWI_WASM_TEST_HOST')),runs=rows),indent=2)+'\n')
        finally:server.shutdown();server.server_close();thread.join()
    verify(root)
    return int(any(row['exit_code'] for row in rows))
if __name__=='__main__':sys.exit(main())
