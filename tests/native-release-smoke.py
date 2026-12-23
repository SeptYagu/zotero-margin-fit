"""Release gate: run the real Linux Zotero GUI engine against a disposable profile."""
import argparse
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((ROOT / 'manifest.json').read_text())
VERSION = MANIFEST['version']


def suite(binary, version, xpi, driver):
    # Firefox content processes can write shutdown metadata a moment after the
    # parent exits. Cleanup of this job-local temp dir must not erase a verified
    # test outcome; no error from launch, results or assertions is suppressed.
    with tempfile.TemporaryDirectory(prefix='marginfit-native-',ignore_cleanup_errors=True) as temp:
        work = Path(temp)
        for name in ['home', 'runtime', 'data', 'profile', 'cache', 'conf', 'tmp']:
            (work / name).mkdir(mode=0o700)
        # Agent on loopback only, with no reusable profile, credentials, library or sync.
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        prefs = {
            'extensions.zotero.useDataDir': True, 'extensions.zotero.dataDir': str(work/'data'),
            'extensions.zotero.firstRun2': False, 'extensions.zotero.sync.autoSync': False,
            'extensions.zotero.repository.autoUpdate': False, 'extensions.zotero.httpServer.enabled': False,
            'extensions.zotero.firstRunGuidance': False, 'extensions.update.enabled': False,
            'extensions.startupScanScopes': 15, 'extensions.autoDisableScopes': 0,
            'app.update.enabled': False, 'app.update.auto': False,
            'devtools.debugger.remote-enabled': True, 'devtools.debugger.chrome-enabled': True,
            'devtools.debugger.prompt-connection': False, 'devtools.debugger.force-local': True,
            'devtools.debugger.remote-port': port, 'marginfit.integrationProfile': True,
            'marginfit.integrationXPI': str(xpi), 'marginfit.integrationExpectedVersion': VERSION,
            'marginfit.integrationResult': str(work/'result.json'),
            'marginfit.integrationFixtures': str(ROOT/'.test-harness/fixtures'),
            'marginfit.integrationSourcePDF': str(ROOT/'.test-harness/fixtures/asymmetric-book.pdf'),
        }
        (work/'profile/user.js').write_text(''.join(f'user_pref({json.dumps(k)}, {json.dumps(v)});\n' for k,v in prefs.items()))
        env = dict(os.environ, HOME=str(work/'home'), XDG_RUNTIME_DIR=str(work/'runtime'),
                   XDG_CONFIG_HOME=str(work/'conf'), XDG_CACHE_HOME=str(work/'cache'), TMPDIR=str(work/'tmp'),
                   MOZ_HEADLESS='1', MOZ_HEADLESS_WIDTH='1536', MOZ_HEADLESS_HEIGHT='1024',
                   MOZ_CRASHREPORTER_DISABLE='1', MOZ_NO_REMOTE='1', NO_AT_BRIDGE='1')
        with (work/'log').open('w') as log:
            p = subprocess.Popen([str(binary), '-no-remote', '-profile',str(work/'profile'),
                   '-chrome','chrome://zotero/content/zoteroPane.xhtml','-ZoteroDebugText',
                   '-ZoteroSkipBundledFiles','-debugger'], env=env, stdin=subprocess.DEVNULL,
                   stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                # Do not consume a debugger connection just to probe readiness.
                # Only retry a transport refusal that occurred before evaluation.
                time.sleep(5)
                deadline = time.monotonic()+270
                result_path=work/'result.json'
                debug=None
                try:
                    while time.monotonic()<deadline and not result_path.exists():
                        if debug is None:
                            debug=subprocess.Popen(['node',str(ROOT/'tests/debugger-driver.cjs'),str(port),str(ROOT/'tests'/driver)],
                                                   cwd=ROOT,env=env,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
                        code=debug.poll()
                        if code is not None and code!=0:
                            _,err=debug.communicate()
                            # A refusal happens before evaluation. All other failures
                            # leave evaluation single-shot; only the app's completed
                            # result (not an ack, progress file, or screenshots) counts.
                            if 'ECONNREFUSED' in err and p.poll() is None:
                                debug=None
                            else:
                                print(err.strip(),flush=True)
                                break
                        if p.poll() is not None: break
                        time.sleep(.3)
                    # When the driver timed out after requesting evaluation, the
                    # app can still be running the suite. Never rerun its side effects.
                    while time.monotonic()<deadline and p.poll() is None and not result_path.exists(): time.sleep(.25)
                    if not result_path.exists(): raise RuntimeError(f'{version} {driver}: no completed result from the real client')
                finally:
                    if debug is not None and debug.poll() is None:
                        debug.terminate();debug.wait(5)
                result=json.loads((work/'result.json').read_text())
                expected={'integration-bootstrap.js':81,'native-spread-integration.js':44,'v0113-mode-toggle-integration.js':34}[driver]
                print(json.dumps({'version':version,'checks':len(result.get('checks',[])), 'passed':result.get('passed'), 'error':result.get('error'), 'details':result.get('details',{}).get('switchFits')}),flush=True)
                if not result.get('passed') or len(result.get('checks',[]))<expected:
                    raise RuntimeError(f'{driver}: {result.get("error") or "incomplete native checks"}')
                if driver=='integration-bootstrap.js':
                    if result['version']!=version or result['measurements']['pluginVersion']!=VERSION:
                        raise RuntimeError('Native report did not verify the requested product and add-on versions')
                print(f'{version} {driver}: {len(result["checks"])} checks',flush=True)
            finally:
                # Also retire remaining children if the browser parent exited first.
                try: os.killpg(p.pid,signal.SIGTERM)
                except ProcessLookupError: pass
                try: p.wait(8)
                except subprocess.TimeoutExpired:
                    try: os.killpg(p.pid,signal.SIGKILL)
                    except ProcessLookupError: pass
                    p.wait(8)


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('binary',type=Path);cli.add_argument('version');cli.add_argument('xpi',type=Path)
    args=cli.parse_args()
    subprocess.run(['node',str(ROOT/'tests/make-fixtures.cjs')],check=True,cwd=ROOT)
    for driver in ['native-spread-integration.js']:
        suite(args.binary.resolve(),args.version,args.xpi.resolve(),driver)
