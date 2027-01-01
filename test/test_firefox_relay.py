"""Contract tests for the Firefox-only loopback media bridge."""
import importlib.util
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import unittest
import urllib.error
import urllib.request
from unittest.mock import MagicMock, patch

TOOLS = Path(__file__).resolve().parents[1] / 'tools'
spec = importlib.util.spec_from_file_location('firefox_relay', TOOLS / 'firefox_relay.py')
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)
PATH = '/api/youtube/media/' + 'a' * 32


class RelayTests(unittest.TestCase):
    def test_lookup_retries_timeout_and_keeps_best_compatible_source(self):
        def media(height):
            response = MagicMock()
            response.__enter__.return_value.read.return_value = ('{"height":%d}' % height).encode()
            return response
        with patch.object(relay.time, 'sleep'), patch.object(relay.urllib.request, 'urlopen') as get:
            for results, expected in [([TimeoutError(), media(720)], 720),
                                      ([media(360), media(720)], 720),
                                      ([media(480), TimeoutError()], 480),
                                      ([media(480), media(360)], 480)]:
                get.side_effect = results
                self.assertEqual(relay.resolve_media('abcdefghijk', None)['height'], expected)
            get.side_effect = [media(480)]
            self.assertEqual(relay.resolve_media('abcdefghijk', '480p30')['height'], 480)
            self.assertTrue(get.call_args.args[0].endswith('?quality=480&reuse=1'))

    def test_relay_cooldown_goes_straight_to_signed_in_fallback(self):
        error = urllib.error.HTTPError('http://localhost', 503, 'unavailable', {}, None)
        with patch.object(relay.urllib.request, 'urlopen', side_effect=error) as get:
            with self.assertRaises(urllib.error.HTTPError):
                relay.resolve_media('abcdefghijk', None)
            get.assert_called_once()

    def test_reject_unrelated_routes_and_unbounded_reads(self):
        with patch.object(relay.urllib.request, 'urlopen') as request:
            for path, start, end in [
                ('/api/health', 0, 5), ('https://example.org', 0, 5),
                (PATH + '?extra=1', 0, 5), (PATH, -1, 100),
                (PATH, 7, 6), (PATH, 0, 1048576)
            ]:
                with self.assertRaises(ValueError):
                    relay.read_range(path, start, end)
            request.assert_not_called()

    def test_response_must_match_requested_offset_and_payload(self):
        response = MagicMock()
        response.__enter__.return_value = response
        response.status = 206
        response.read.return_value = b'abcd'
        with patch.object(relay.urllib.request, 'urlopen', return_value=response) as request:
            response.headers = {'Content-Range': 'bytes 100-103/104'}
            self.assertEqual(relay.read_range(PATH, 100, 200), (b'abcd', 104))
            self.assertEqual(request.call_args.args[0].get_header('Range'), 'bytes=100-200')
            for bad in ['bytes 0-3/104', 'bytes 100-105/106', 'bytes 100-201/202', '']:
                response.headers = {'Content-Range': bad}
                with self.assertRaises(ValueError):
                    relay.read_range(PATH, 100, 200)

    def test_loopback_player_routes_and_shutdown(self):
        proc = subprocess.Popen([sys.executable, str(TOOLS / 'firefox_native.py'),
            'abcdefghijk', '17', 'true', '[[30,50]]', 'webm'], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            url = proc.stdout.readline().decode().strip()
            self.assertRegex(url, r'^http://127\.0\.0\.1:\d+/[0-9a-f]{32}/watch\?v=abcdefghijk$')
            with urllib.request.urlopen(url, timeout=3) as res:
                page = res.read().decode()
                self.assertIn('offset=17', page)
                self.assertIn('window.skips=[[30,50]]', page)
                self.assertEqual(res.headers['Cache-Control'], 'no-store')
                self.assertNotIn('/api/youtube/media/', page)
            for path, headers, expected in [
                ('other', {}, 404), ('video', {'Range':'bytes=7-3'}, 416),
                ('video', {'Host':'unrelated.invalid'}, 403),
            ]:
                req = urllib.request.Request(url.rsplit('/',1)[0]+'/'+path, headers=headers)
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(req, timeout=3)
                self.assertEqual(error.exception.code, expected)
                error.exception.close()
            def fetch(track):
                req = urllib.request.Request(url.rsplit('/', 1)[0] + '/' + track, headers={'Range': 'bytes=0-3'})
                with urllib.request.urlopen(req, timeout=3) as response:
                    self.assertEqual(response.headers['Content-Type'], 'audio/webm' if track == 'audio' else 'video/mp4')
                    return response.read()
            with ThreadPoolExecutor(max_workers=4) as pool:
                video = pool.submit(fetch, 'video')
                self.assertEqual(pool.submit(proc.stdout.readline).result(2).rstrip(), b'video 0 3')
                audio = pool.submit(fetch, 'audio')
                self.assertEqual(pool.submit(proc.stdout.readline).result(2).rstrip(), b'audio 0 3')
                proc.stdin.write(b'audio 4 4\nsoun')
                proc.stdin.flush()
                self.assertEqual(audio.result(2), b'soun')
                self.assertFalse(video.done())
                proc.stdin.write(b'video 4 4\nfilm')
                proc.stdin.flush()
                self.assertEqual(video.result(2), b'film')
            proc.stdin.close()
            self.assertEqual(proc.wait(timeout=4), 0)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                stream.close()
