"""Package a clean checkout, or stage/activate a trusted bundle on the OpenPlay VM."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import tempfile
import time
import urllib.request
import zipfile

ROOT = Path.home() / '.local/share/openplay'
RELEASES = ROOT / 'releases'
SERVICES = ('openplay-app', 'openplay-capture')
BASE = 'http://127.0.0.1:18787'
FILES = set("""server.mjs youtube.mjs youtube-hls.mjs extractor-command.mjs jellyfin-hls.mjs jellyfin-playback.mjs jellyfin-sessions.mjs
tools/capture_proxy.py tools/firefox_native.py tools/firefox_relay.py tools/start_vm_capture.py
tools/vm_capture_reader.py tools/vm_source_control.py tools/vm_youtube_feed.py tools/issue_pairing_pin.mjs tools/public_pairing.mjs package.json package-lock.json
requirements-youtube.txt LICENSE dist/index.html""".split())
ASSET = re.compile(r'dist/assets/[\w-]+\.(?:js|css)(?:\.gz|\.br)?')
# Installed outside the app/capture archive. Never collect runtime config,
# pairing state, credentials, databases or arbitrary files from these roots.
COMPANIONS = ('public_gateway.mjs', 'tailnet_gateway.mjs', 'public_pairing.mjs',
              'modern_series_catalog.py', 'series_collections.py')


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def companion_record(rev):
    result = {}
    for name in COMPANIONS:
        path = 'tools/' + name
        data = subprocess.check_output(['git', 'show', rev + ':' + path])
        result[name] = dict(revision=output('git', 'log', '-1', '--format=%H', rev, '--', path),
                            sha256=digest(data))
    return result


def verify_companions(manifest, gateway_dir, catalogue_dir):
    records = manifest.get('companions', {})
    if set(records) != set(COMPANIONS):
        raise ValueError('Missing or unexpected companion records')
    mismatches = []
    for name in COMPANIONS:
        record = records[name]
        file = (catalogue_dir if name.endswith('.py') else gateway_dir) / name
        if (not re.fullmatch('[a-f0-9]{40}', record.get('revision', '')) or not file.is_file()
                or digest(file.read_bytes()) != record.get('sha256')):
            mismatches.append(name)
    if mismatches:
        raise ValueError('Missing or different companion files: ' + ', '.join(mismatches))


def build(target, companions=None):
    os.chdir(Path(__file__).resolve().parents[1])
    if output('git', 'status', '--porcelain'):
        raise SystemExit('Commit or isolate outstanding changes before packaging.')
    rev = output('git', 'rev-parse', 'HEAD')
    records = companion_record(rev)
    if companions and companions.exists():
        raise SystemExit('Provide an unused companion directory')
    with tempfile.TemporaryDirectory() as temp:
        # Never ship local public/, .env files, old dist/, or unrelated tools.
        subprocess.run(['node', '--input-type=module', '-e',
                        "import {build} from 'vite'; await build({publicDir:false,envDir:false,"
                        "build:{outDir:process.argv[1],emptyOutDir:false}})", temp], check=True)
        files = {name: subprocess.check_output(['git', 'show', rev + ':' + name])
                 for name in FILES if not name.startswith('dist/')}
        for path in Path(temp).rglob('*'):
            if path.is_file():
                name = 'dist/' + path.relative_to(temp).as_posix()
                if name not in FILES and not ASSET.fullmatch(name):
                    raise ValueError('Unexpected frontend output')
                files[name] = path.read_bytes()
        if output('git', 'status', '--porcelain') or output('git', 'rev-parse', 'HEAD') != rev:
            raise SystemExit('Checkout changed during build')
        manifest = dict(revision=rev, files={name: digest(data) for name, data in files.items()},
                        companions=records)
        if companions:
            companions.mkdir()
            for name in COMPANIONS:
                (companions / name).write_bytes(subprocess.check_output(['git', 'show', rev + ':tools/' + name]))
            verify_companions(manifest, companions, companions)
        with zipfile.ZipFile(target, 'x', zipfile.ZIP_DEFLATED) as archive:
            for name in sorted(files):
                archive.writestr(zipfile.ZipInfo(name), files[name], zipfile.ZIP_DEFLATED)
            archive.writestr(zipfile.ZipInfo('manifest.json'), json.dumps(manifest, sort_keys=True))
    print(rev, digest(target.read_bytes()), target)


def system(*args):
    return output('systemctl', '--user', *args)


def active_dir():
    paths = {Path(system('show', unit, '-p', 'WorkingDirectory', '--value')).resolve() for unit in SERVICES}
    if len(paths) != 1 or next(iter(paths)).parent != RELEASES:
        raise RuntimeError('Unexpected app or capture directory')
    return paths.pop()


def stage(bundle, expected, old):
    if not bundle or not expected or digest(bundle.read_bytes()) != expected:
        raise ValueError('Bundle checksum mismatch')
    with zipfile.ZipFile(bundle) as archive:
        manifest = json.loads(archive.read('manifest.json'))
        rev, files = manifest['revision'], manifest['files']
        if not re.fullmatch('[a-f0-9]{40}', rev) or not FILES <= files.keys():
            raise ValueError('Incomplete release')
        if any(name not in FILES and not ASSET.fullmatch(name) for name in files):
            raise ValueError('Unexpected release file')
        target = RELEASES / ('media-' + rev + '-' + expected[:12])
        if not target.exists():
            with tempfile.TemporaryDirectory(dir=RELEASES) as tmp:
                work = Path(tmp)
                for name, sha in files.items():
                    data = archive.read(name)
                    if digest(data) != sha:
                        raise ValueError(name)
                    dest = work / name
                    dest.parent.mkdir(exist_ok=True, parents=True)
                    dest.write_bytes(data)
                (work / 'manifest.json').write_bytes(archive.read('manifest.json'))
                (work / 'node').symlink_to((old / 'node').resolve(strict=True))
                # Preserve installed test media and hashed assets for open tabs.
                assets = work / 'dist/assets'
                for source in (old / 'dist/assets').iterdir():
                    dest = assets / source.name
                    if (not dest.exists() and not source.is_symlink() and source.is_file() and
                            (source.name.startswith('openplay-check-') or ASSET.fullmatch('dist/assets/' + source.name))):
                        shutil.copyfile(source, dest)
                for name in files:
                    if name.endswith('.py'):
                        compile((work / name).read_bytes(), name, 'exec')
                    if name.endswith('.mjs'):
                        subprocess.run([work / 'node', '--check', work / name], check=True)
                work.rename(target)
        if (target.is_symlink() or (target / 'manifest.json').read_bytes() != archive.read('manifest.json')
                or any(digest((target / key).read_bytes()) != value for key, value in files.items())):
            raise RuntimeError('Staged release did not match manifest')
        print('Verified', target)
        return target, rev


def fetch(path):
    with urllib.request.urlopen(BASE + path, timeout=3) as response:
        return response.read()


def idle():
    capture = json.loads(fetch('/capture/status'))
    if capture.get('opening') or capture['state'] not in ('idle', 'stopped'):
        raise RuntimeError('Capture is active')
    if json.loads(fetch('/api/health')).get('playbackActive'):
        raise RuntimeError('Playback is active or media was recently requested')
    if output('ss', '-Htn', 'state', 'established', 'sport', '=', ':18787'):
        raise RuntimeError('App connections still active')


def verify(target, rev):
    if active_dir() != target:
        raise RuntimeError('Wrong service directory')
    for unit in SERVICES:
        pid = system('show', unit, '-p', 'MainPID', '--value')
        if Path('/proc', pid, 'cwd').resolve() != target:
            raise RuntimeError('Wrong running process')
    health = json.loads(fetch('/api/health'))
    if not health.get('ok') or health.get('revision') != rev:
        raise RuntimeError('Incorrect revision')
    html = fetch('/')
    if html != (target / 'dist/index.html').read_bytes():
        raise RuntimeError('Unexpected frontend')
    entry = re.search(rb'src="(/assets/index-[\w-]+\.js)"', html)[1].decode()
    if fetch(entry) != (target / 'dist' / entry[1:]).read_bytes():
        raise RuntimeError('Unexpected entry bundle')
    if json.loads(fetch('/capture/status'))['state'] not in ('idle', 'stopped', 'ready', 'starting'):
        raise RuntimeError('Capture unavailable')
    print('Healthy', target.name, entry)


def switch(old, target, rev):
    if old == target:
        return verify(target, rev)
    idle()
    overrides = {}
    for unit in SERVICES:
        drop = Path.home() / '.config/systemd/user' / (unit + '.service.d') / 'zzzzzz-media-release.conf'
        drop.parent.mkdir(exist_ok=True, parents=True)
        overrides[drop] = drop.read_bytes() if drop.exists() else None
    snapshot = Path(tempfile.mkdtemp(prefix='rollback-', dir=ROOT))
    (snapshot / 'previous').write_text(old.name)
    for drop, data in overrides.items():
        if data is not None:
            (snapshot / drop.parent.name).write_bytes(data)
    print('Previous release', old, 'backup', snapshot, flush=True)
    try:
        system('stop', *SERVICES)
        for drop, cmd in zip(overrides, (f'{target}/node {target}/server.mjs',
                                         f'/usr/bin/python3 {target}/tools/capture_proxy.py')):
            temp = drop.with_suffix('.pending')
            temp.write_text(f'[Service]\nWorkingDirectory={target}\nExecStart=\nExecStart={cmd}\n'
                            f'Environment=OPENPLAY_REVISION={rev or ""}\n'
                            f'Environment=PATH={target}:/usr/local/bin:/usr/bin:/bin\n')
            temp.replace(drop)
        system('daemon-reload')
        system('start', *SERVICES)
        for attempt in range(10):
            try:
                return verify(target, rev)
            except (OSError, RuntimeError):
                if attempt == 9:
                    raise
                time.sleep(.5)
    except BaseException:
        system('stop', *SERVICES)
        for drop, data in overrides.items():
            if data is None:
                drop.unlink(missing_ok=True)
            else:
                drop.write_bytes(data)
        system('daemon-reload')
        system('start', *SERVICES)
        raise


def summarize(lines):
    # Journal lines can include sensitive context. Retain only known counters
    # and bounded timing values, never arbitrary labels or response bodies.
    times = {key: [] for key in ('fresh', 'revalidated', 'failed')}
    counts = dict(retries=0, cooldowns=0, fullyDenied=0, relaySelections=0,
                  watchFallbacks=0, advancingChecks=0, capturesStarted=0)
    events = {
        'Firefox retrying media lookup before opening the player.': 'retries',
        'Firefox media lookup skipped after repeated HTTP 403 responses': 'cooldowns',
        'Firefox selected local media playback.': 'relaySelections',
        'Using the signed-in YouTube page after relay failure': 'watchFallbacks',
        'Firefox confirmed advancing media time.': 'advancingChecks',
        'Firefox capture started with fullscreen video confirmed.': 'capturesStarted',
    }
    prefix = 'Firefox media lookup {'
    for line in lines:
        for marker, counter in events.items():
            if line.startswith(marker):
                counts[counter] += 1
                break
        if not line.startswith(prefix):
            continue
        try:
            data = json.loads(line[len(prefix)-1:])
        except ValueError:
            continue
        outcome, ms = data.get('outcome'), data.get('totalMs')
        if not isinstance(outcome, str) or outcome not in times or type(ms) is not int or not 0 <= ms <= 120000:
            continue
        times[outcome].append(ms)
        probes = data.get('probes')
        if outcome == 'failed' and type(probes) is int and probes > 0 and probes == data.get('denied'):
            counts['fullyDenied'] += 1
    return dict(events=counts, lookups={key: dict(count=len(samples),
                medianMs=statistics.median(samples) if samples else None) for key, samples in times.items()})


def report():
    lines = output('journalctl', '--user', '-u', SERVICES[0], '-u', SERVICES[1],
                   '--since', '24 hours ago', '-n', '5000', '--no-pager', '-o', 'cat')
    result = summarize(lines.splitlines())
    result['window'] = 'Last 24 hours, up to 5000 service log lines across releases'
    result['releaseDirectories'] = sum(p.is_dir() and not p.is_symlink() for p in RELEASES.iterdir())
    result['freeMiB'] = shutil.disk_usage(RELEASES).free // (1024 * 1024)
    print(json.dumps(result, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['build', 'stage', 'activate', 'rollback', 'status', 'report', 'verify-companions'])
    parser.add_argument('path', type=Path, nargs='?')
    parser.add_argument('--sha256')
    parser.add_argument('--companions', type=Path, help='Export separately deployed tools to a new directory')
    parser.add_argument('--gateway-dir', type=Path)
    parser.add_argument('--catalogue-dir', type=Path)
    args = parser.parse_args()
    if args.action == 'build':
        if not args.path:
            parser.error('Provide an unused zip path')
        return build(args.path.resolve(), args.companions.resolve() if args.companions else None)
    if args.action == 'verify-companions':
        if not (args.path and args.gateway_dir and args.catalogue_dir):
            parser.error('Provide an app archive or manifest, --gateway-dir and --catalogue-dir')
        if zipfile.is_zipfile(args.path):
            with zipfile.ZipFile(args.path) as archive:
                manifest = json.loads(archive.read('manifest.json'))
        else:
            manifest = json.loads(args.path.read_bytes())
        verify_companions(manifest, args.gateway_dir, args.catalogue_dir)
        print('Companion files match the release manifest.')
        return
    if args.action == 'report':
        return report()
    import fcntl
    os.umask(0o077)
    with (ROOT / 'media-release.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        old = active_dir()
        if args.action in ('stage', 'activate'):
            target, rev = stage(args.path, args.sha256, old)
            if args.action == 'activate':
                switch(old, target, rev)
            return
        if args.action == 'rollback' and (not args.path or args.path.name != str(args.path)):
            parser.error('Supply the name of a previous release')
        target = old if args.action == 'status' else (RELEASES / args.path).resolve()
        if target.parent != RELEASES or not (target / 'server.mjs').is_file():
            parser.error('Expected an existing release directory name')
        manifest = target / 'manifest.json'
        rev = None
        if manifest.exists():
            data = json.loads(manifest.read_bytes())
            rev = data['revision']
            if not re.fullmatch('[a-f0-9]{40}', rev) or any(
                    digest((target / name).read_bytes()) != sha for name, sha in data['files'].items()):
                raise RuntimeError('Release files differ from manifest')
        switch(old, target, rev)


if __name__ == '__main__':
    main()
