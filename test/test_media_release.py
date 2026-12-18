import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('release', Path(__file__).resolve().parents[1] / 'tools/media_release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_busy_capture_and_direct_clients_prevent_switch(self):
        with patch.object(release, 'fetch', return_value=b'{"state":"ready"}'), patch.object(release, 'system') as system:
            with self.assertRaisesRegex(RuntimeError, 'Capture is active'):
                release.switch(Path('old'), Path('new'), 'a'*40)
            system.assert_not_called()
        with patch.object(release, 'fetch', return_value=b'{"state":"idle"}'), patch.object(release, 'output', return_value='busy'):
            with self.assertRaisesRegex(RuntimeError, 'connections'):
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

    def test_checksum_failure_before_staging(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'release.zip'
            path.write_bytes(b'bad bundle')
            with self.assertRaisesRegex(ValueError, 'checksum'):
                release.stage(path, '0'*64, None)
