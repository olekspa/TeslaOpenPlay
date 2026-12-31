import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('release', Path(__file__).resolve().parents[1] / 'tools/media_release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_companion_record_excludes_private_files_and_detects_drift(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            gateways, catalog = base / 'gateways', base / 'catalog'
            gateways.mkdir()
            catalog.mkdir()
            files = {}
            for name in release.COMPANIONS:
                file = (catalog if name.endswith('.py') else gateways) / name
                file.write_bytes(name.encode())
                files[name] = dict(revision='a'*40, sha256=release.digest(file.read_bytes()))
            (gateways / '.env').write_text('private')
            manifest = dict(companions=files)
            release.verify_companions(manifest, gateways, catalog)
            (gateways / 'public_gateway.mjs').write_text('changed')
            (catalog / 'modern_series_catalog.py').unlink()
            with self.assertRaisesRegex(ValueError, 'public_gateway.mjs, modern_series_catalog.py'):
                release.verify_companions(manifest, gateways, catalog)
            with self.assertRaisesRegex(ValueError, 'unexpected companion'):
                release.verify_companions(dict(companions={**files, '.env': {}}), gateways, catalog)

    def test_release_includes_capture_helpers(self):
        import ast
        proxy = Path(release.__file__).with_name('capture_proxy.py')
        helpers = {node.args[0].value for node in ast.walk(ast.parse(proxy.read_bytes()))
                   if isinstance(node, ast.Call) and getattr(node.func, 'attr', '') == 'with_name'
                   and isinstance(node.args[0], ast.Constant) and node.args[0].value.endswith('.py')}
        self.assertIn('vm_youtube_feed.py', helpers)
        self.assertTrue({'tools/' + name for name in helpers} <= release.FILES)

    def test_busy_capture_and_direct_clients_prevent_switch(self):
        with patch.object(release, 'fetch', return_value=b'{"state":"ready"}'), patch.object(release, 'system') as system:
            with self.assertRaisesRegex(RuntimeError, 'Capture is active'):
                release.switch(Path('old'), Path('new'), 'a'*40)
            system.assert_not_called()
        with patch.object(release, 'fetch', return_value=b'{"state":"idle"}'), patch.object(release, 'output', return_value='busy'):
            with self.assertRaisesRegex(RuntimeError, 'connections'):
                release.idle()
        with patch.object(release, 'fetch', return_value=b'{"state":"idle","opening":true}'):
            with self.assertRaisesRegex(RuntimeError, 'Capture is active'):
                release.idle()
        with patch.object(release, 'fetch', side_effect=[b'{"state":"idle"}', b'{"playbackActive":true}']):
            with self.assertRaisesRegex(RuntimeError, 'Playback is active'):
                release.idle()

    def test_failed_verification_restores_both_service_overrides(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, 'home', return_value=Path(tmp)), \
                patch.object(release, 'ROOT', Path(tmp)), patch.object(release, 'idle'), \
                patch.object(release, 'system') as system, patch.object(release.time, 'sleep'), \
                patch.object(release, 'verify', side_effect=RuntimeError('wrong build')):
            base = Path(tmp) / '.config/systemd/user'
            app, capture = [base / (s + '.service.d') / 'zzzzzz-media-release.conf' for s in release.SERVICES]
            app.parent.mkdir(parents=True)
            app.write_bytes(b'previous')
            with self.assertRaisesRegex(RuntimeError, 'wrong build'):
                release.switch(Path('old'), Path('new'), 'a'*40)
            self.assertEqual(app.read_bytes(), b'previous')
            self.assertFalse(capture.exists())
            system.assert_called_with('start', *release.SERVICES)

    def test_report_aggregates_only_known_non_sensitive_fields(self):
        report = release.summarize([
            'Firefox media lookup {"outcome":"fresh","totalMs":300,"title":"private"}',
            'Firefox media lookup {"outcome":"fresh","totalMs":100}',
            'Firefox media lookup {"outcome":"failed","totalMs":5000,"denied":7,"probes":7}',
            'Firefox media lookup {"outcome":"private","totalMs":40}',
            'Firefox media lookup {truncated',
            'Firefox retrying media lookup before opening the player.',
            'Using the signed-in YouTube page after relay failure (private).',
        ])
        self.assertEqual(report['lookups']['fresh'], {'count': 2, 'medianMs': 200})
        self.assertEqual(report['events']['fullyDenied'], 1)
        self.assertEqual(report['events']['watchFallbacks'], 1)
        self.assertEqual(report['events']['retries'], 1)
        self.assertNotIn('private', str(report))

    def test_checksum_failure_before_staging(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'release.zip'
            path.write_bytes(b'bad bundle')
            with self.assertRaisesRegex(ValueError, 'checksum'):
                release.stage(path, '0'*64, None)
