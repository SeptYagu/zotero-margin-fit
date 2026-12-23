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
    with tempfile.TemporaryDirectory(prefix='marginfit-native-') as temp:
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
                deadline = time.monotonic()+45
                while True:
                    r=subprocess.run(['node',str(ROOT/'tests/debugger-driver.cjs'),str(port),str(ROOT/'tests'/driver)],
                                     cwd=ROOT,env=env,capture_output=True,text=True,timeout=90)
                    if r.returncode==0:
                        break
                    if 'ECONNREFUSED' not in r.stderr or p.poll() is not None or time.monotonic()>deadline:
                        raise RuntimeError(r.stderr or 'Zotero debugger did not become ready')
                    time.sleep(.5)
                deadline=time.monotonic()+270
                while not (work/'result.json').exists() and p.poll() is None and time.monotonic()<deadline: time.sleep(.25)
                result=json.loads((work/'result.json').read_text())
                if not result.get('passed') or not result.get('checks'): raise RuntimeError(f'{driver}: {result.get("error")}')
                if driver=='integration-bootstrap.js':
                    if result['version']!=version or result['measurements']['pluginVersion']!=VERSION:
                        raise RuntimeError('Native report did not verify the requested product and add-on versions')
                print(f'{version} {driver}: {len(result["checks"])} checks',flush=True)
            finally:
                if p.poll() is None:
                    os.killpg(p.pid,signal.SIGTERM)
                    try: p.wait(8)
                    except subprocess.TimeoutExpired:
                        os.killpg(p.pid,signal.SIGKILL);p.wait(8)


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('binary',type=Path);cli.add_argument('version');cli.add_argument('xpi',type=Path)
    args=cli.parse_args()
    subprocess.run(['node',str(ROOT/'tests/make-fixtures.cjs')],check=True,cwd=ROOT)
    for driver in ['integration-bootstrap.js','native-spread-integration.js','v0113-mode-toggle-integration.js']:
        suite(args.binary.resolve(),args.version,args.xpi.resolve(),driver)
