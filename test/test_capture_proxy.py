import importlib.util
from concurrent.futures import ThreadPoolExecutor
import io
import json
import os
import runpy
import shlex
import signal
import socket
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from unittest.mock import patch, Mock

spec = importlib.util.spec_from_file_location('capture_proxy', Path(__file__).resolve().parents[1]/'tools'/'capture_proxy.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class CaptureControlTests(unittest.TestCase):
    def test_playback_cancels_browsing_and_waits_for_tab_cleanup(self):
        reading = threading.Event()
        canceled = threading.Event()
        finish_cleanup = threading.Event()
        controlling = threading.Event()

        def read_library(_view, _query, cancel):
            reading.set()
            self.assertTrue(cancel.wait(3))
            canceled.set()
            self.assertTrue(finish_cleanup.wait(3))
            raise BlockingIOError('Browsing interrupted for playback')

        def control():
            with module.capture_controls():
                controlling.set()

        with patch.object(module, 'VM_LOCAL', True), patch.object(module, 'read_youtube_library', side_effect=read_library):
            with ThreadPoolExecutor(max_workers=2) as workers:
                browse = workers.submit(module.youtube_library, 'home', '')
                try:
                    self.assertTrue(reading.wait(3))
                    playback = workers.submit(control)
                    self.assertTrue(canceled.wait(3))
                    self.assertFalse(controlling.is_set())
                    with self.assertRaises(BlockingIOError):
                        module.youtube_library('subscriptions', '')
                finally:
                    finish_cleanup.set()
                with self.assertRaises(BlockingIOError):
                    browse.result(timeout=3)
                playback.result(timeout=3)
                self.assertTrue(controlling.is_set())

    def test_interrupted_browsing_closes_scratch_tab_before_releasing_session(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        commands = []

        def call(command, **_kwargs):
            commands.append(command)
            return {'value': 'original', 'handle': 'scratch'}

        def ready(readers, _writers, _errors, _timeout):
            return (readers if 'WebDriver:Navigate' in commands else [], [], [])

        browser = Mock(call=call)
        with patch.object(feed['select'], 'select', side_effect=ready):
            with self.assertRaises(InterruptedError):
                feed['read_page'](browser, 'home', '', interruptible=True)
        self.assertEqual(commands[-4:], ['WebDriver:SwitchToWindow', 'WebDriver:CloseWindow',
                                        'WebDriver:SwitchToWindow', 'WebDriver:DeleteSession'])

    def test_open_uses_only_validated_video_id(self):
        commands = module.control_commands('open', 'abcdefghijk')
        self.assertEqual(len(commands), 7)
        self.assertTrue(commands[0].endswith('key Escape'))
        self.assertTrue(commands[2].endswith('about:blank'))
        self.assertTrue(commands[5].endswith('watch?v=abcdefghijk'))
        for bad in ('bad', 'abcdefghij;', 'abcdefghij/', None):
            with self.assertRaises(ValueError): module.control_commands('open', bad)

    def test_only_known_controls_are_allowed(self):
        for action in ('toggle', 'back', 'forward'):
            self.assertEqual(len(module.control_commands(action)), 1)
        with self.assertRaises(ValueError): module.control_commands('anything-else')

    def test_capture_requires_confirmed_fullscreen_before_starting(self):
        owner = patch.multiple(module, source_video_id='abcdefghijk', source_owner='a'*32, capture_lease=None)
        owner.start()
        self.addCleanup(owner.stop)
        server = module.http.server.ThreadingHTTPServer(('127.0.0.1', 0), module.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        request = urllib.request.Request(f'http://127.0.0.1:{server.server_port}/capture/start',
            data=json.dumps(dict(videoId='abcdefghijk', quality='360p15', lease='a'*32)).encode(),
            headers={'Origin':'http://127.0.0.1:5173','Content-Type':'application/json'})
        with patch.object(module, 'require_video_fullscreen', side_effect=module.VideoPresentationError), patch.object(module, 'start_capture') as start:
            with self.assertRaises(urllib.error.HTTPError) as rejected:
                urllib.request.urlopen(request, timeout=3)
            self.assertEqual(rejected.exception.code, 409)
            start.assert_not_called()
        with patch.object(module, 'require_video_fullscreen') as verify, patch.object(module, 'start_capture') as start:
            with urllib.request.urlopen(request, timeout=3) as response:
                self.assertEqual(response.status, 200)
            verify.assert_called_once_with('abcdefghijk')
            start.assert_called_once_with('360p15', 'abcdefghijk')

    def test_fullscreen_check_sends_the_helper_to_container_stdin(self):
        result = dict(state='fullscreen', seen=['can-enter', 'fullscreen'], clicks=2, errors=0, ms=2900)
        with patch.object(module.subprocess, 'run', return_value=Mock(returncode=0, stdout=json.dumps(result).encode())) as run:
            module.require_video_fullscreen('abcdefghijk')
            command = shlex.split(run.call_args.args[0][-1])
            self.assertIn('-i', command)
            self.assertEqual(command[-4:], ['python3', '-', 'capture-fullscreen', 'abcdefghijk'])
            self.assertIn(b'VIDEO_PRESENTATION', run.call_args.kwargs['input'])

    def test_fullscreen_retries_ignored_click_and_waits_for_stable_playback(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        clock = 0.0
        browser = Mock()

        def sleep(seconds):
            nonlocal clock
            clock += seconds

        def state(*_args):
            if clock < 17:
                return 'ad-playing'
            if clock < 19:
                return 'can-enter'
            return 'fullscreen'

        browser.script.side_effect = state
        browser.call.return_value = {'value': {'element-6066-11e4-a52e-4f735466cecf': 'button'}}
        with patch.object(feed['time'], 'monotonic', side_effect=lambda: clock), patch.object(feed['time'], 'sleep', side_effect=sleep):
            result = feed['ensure_fullscreen'](browser, 'abcdefghijk')
        clicks = [call for call in browser.call.call_args_list if call.args[0] == 'WebDriver:ElementClick']
        self.assertEqual(len(clicks), 2)
        self.assertEqual(result['seen'], ['ad-playing', 'can-enter', 'fullscreen'])
        self.assertEqual(result['state'], 'fullscreen')
        self.assertGreaterEqual(result['ms'], 19600)
        self.assertEqual(browser.call.call_args.args[0], 'WebDriver:DeleteSession')

    def test_original_audio_switch_is_requested_once_before_stability_check(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        browser = Mock()
        browser.script.side_effect = lambda _code, _id, switched: 'fullscreen' if switched else 'audio-switch-requested'
        with patch.object(feed['time'], 'monotonic', side_effect=iter(range(12))), patch.object(feed['time'], 'sleep'):
            result = feed['ensure_fullscreen'](browser, 'abcdefghijk')
        self.assertEqual(result['seen'], ['audio-switch-requested', 'fullscreen'])
        self.assertEqual(result['state'], 'fullscreen')
        with patch.object(module.subprocess, 'run', return_value=Mock(returncode=0, stdout=json.dumps(result).encode())):
            module.require_video_fullscreen('abcdefghijk')

    def test_stuck_geometry_reenters_once_and_requires_stable_fullscreen(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        for recover in (True, False):
            browser = Mock()
            browser.call.return_value = {'value': {'element-6066-11e4-a52e-4f735466cecf': 'button'}}
            clock = 0
            resets = []

            def sleep(seconds):
                nonlocal clock
                clock += seconds

            def probe(_script, _id, _audio, reset=False):
                if reset:
                    resets.append(clock)
                if recover and resets and clock > resets[0]:
                    return 'can-enter' if clock < 3 else 'fullscreen'
                return 'fullscreen-geometry'

            browser.script.side_effect = probe
            with patch.object(feed['time'], 'monotonic', side_effect=lambda: clock), patch.object(feed['time'], 'sleep', side_effect=sleep):
                result = feed['ensure_fullscreen'](browser, 'abcdefghijk')
            self.assertEqual(resets, [2])
            self.assertEqual(result['state'], 'fullscreen' if recover else 'fullscreen-geometry')
            self.assertEqual(result['clicks'], int(recover))
            self.assertGreaterEqual(clock, 3.6)

    def test_fullscreen_ignores_wrong_video_and_reports_timeout_reason(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        clock = 0.0
        browser = Mock()
        browser.script.return_value = 'source-mismatch'

        def sleep(seconds):
            nonlocal clock
            clock += seconds

        with patch.object(feed['time'], 'monotonic', side_effect=lambda: clock), patch.object(feed['time'], 'sleep', side_effect=sleep):
            result = feed['ensure_fullscreen'](browser, 'abcdefghijk')
        self.assertEqual(result['clicks'], 0)
        response = Mock(returncode=0, stdout=json.dumps(result).encode())
        with patch.object(module.subprocess, 'run', return_value=response):
            with self.assertRaisesRegex(module.VideoPresentationError, '^source-mismatch$'):
                module.require_video_fullscreen('abcdefghijk')

    def test_capture_status_distinguishes_source_failure_from_encoder_health(self):
        with patch.object(module, 'capture_status', return_value='ready'), patch.multiple(
                module, capture_lease='active', capture_monitor=module.CaptureMonitor('active', 37)):
            module.capture_monitor.failed = True
            status = module.capture_details()
            self.assertEqual(status['state'], 'source-error')
            self.assertEqual(status['firefoxFailedAt'], 37)
            self.assertEqual(status['tag'], module.capture_tag('active'))
            module.capture_lease = 'other'
            self.assertNotIn('firefoxFailedAt', module.capture_details())
            self.assertEqual(module.capture_details()['state'], 'ready')
            self.assertEqual(module.capture_details()['tag'], module.capture_tag('other'))
            module.capture_monitor = module.CaptureMonitor('other')
            self.assertEqual(module.capture_details()['state'], 'ready')

    def test_library_disconnect_does_not_escape_response_writer(self):
        handler = object.__new__(module.Handler)
        handler.wfile = Mock()
        handler.wfile.write.side_effect = BrokenPipeError()
        handler.write_payload(b'{}')
        handler.wfile.write.side_effect = OSError('unrelated')
        with self.assertRaises(OSError):
            handler.write_payload(b'{}')

    def test_capture_waits_for_two_complete_segments(self):
        for output, expected in [(None, False), (b'0', False), (b'1', True)]:
            with patch.object(module.media_reader, 'read', return_value=output) as read:
                self.assertEqual(module.playlist_ready('a' * 32), expected)
                read.assert_called_once_with('ready', 'a' * 32)

    def test_reject_bad_frame(self):
        for data in (b'', b'\x00\x00\x00\x05abc', b'\x7f'*4):
            with self.assertRaises((OSError, ValueError)):
                module.read_packet(io.BytesIO(data))

    def test_end_time_is_stable_and_scoped_to_the_lease(self):
        with patch.multiple(module, VM_LOCAL=True, capture_lease='lease1', source_video_id='abcdefghijk',
                            capture_monitor=None, capture_started_at=10), \
                patch.object(module.subprocess, 'run') as run, patch.object(module, 'capture_status', return_value='ready'), \
                patch.object(module.time, 'monotonic', side_effect=[30, 35]):
            run.return_value.stdout = b'"ended"'
            module.monitor_capture(30)
            module.monitor_capture(35)
            self.assertEqual(module.capture_details()['endedAtCapture'], 20)
            module.capture_lease = 'lease2'
            self.assertNotIn('endedAtCapture', module.capture_details())

    def test_monitor_retries_only_twice_and_resets_with_new_lease(self):
        with patch.multiple(module, VM_LOCAL=True, capture_lease='lease1', source_video_id='abcdefghijk',
                            capture_monitor=None), \
                patch.object(module.subprocess, 'run') as run:
            run.return_value.stdout = b'39'
            module.monitor_capture(1)
            run.return_value.stdout = b'"retried"'
            module.monitor_capture(5)
            self.assertIn('abcdefghijk 39 1', run.call_args.args[0][-1])
            module.monitor_capture(7)
            module.monitor_capture(20)
            self.assertFalse(module.capture_monitor.failed)
            run.return_value.stdout = b'"watch-error"'
            module.monitor_capture(40)
            self.assertIn('abcdefghijk 39 0', run.call_args.args[0][-1])
            self.assertTrue(module.capture_monitor.failed)
            module.monitor_capture(45)
            self.assertEqual(run.call_count, 4)
            module.capture_lease = None
            module.monitor_capture(50)
            self.assertEqual(run.call_count, 4)
            module.capture_lease = 'lease2'
            module.monitor_capture(51)
            self.assertIn('abcdefghijk 0 1', run.call_args.args[0][-1])

    def test_repeated_confirmed_watch_errors_are_checked_before_the_audio_reserve_runs_out(self):
        with patch.multiple(module, VM_LOCAL=True, capture_lease='current', source_video_id='abcdefghijk',
                            capture_monitor=None), patch.object(module.subprocess, 'run') as run:
            for now, reply in [(1, 60), (5, 'retried'), (9, 'retried'), (13, 'watch-error')]:
                run.return_value.stdout = json.dumps(reply).encode()
                module.monitor_capture(now)
            self.assertEqual(run.call_count, 4)
            self.assertIn('abcdefghijk 60 0', run.call_args.args[0][-1])
            self.assertTrue(module.capture_monitor.failed)
            self.assertEqual(module.capture_monitor.total, 2)

    def test_final_reload_is_confirmed_and_repeated_stalls_are_bounded(self):
        with patch.multiple(module, VM_LOCAL=True, capture_lease='t', source_video_id='abcdefghijk',
                            capture_monitor=None), \
                patch.object(module, 'capture_status', return_value='ready'), \
                patch.object(module.subprocess, 'run') as run:
            def poll(now, reply):
                run.return_value.stdout = json.dumps(reply).encode()
                module.monitor_capture(now)
                return module.capture_details()
            for now, reply in [(1, 35), (5, 'retried'), (20, 'retried'), (35, 49), (39, 53)]:
                self.assertEqual(poll(now, reply)['state'], 'ready')
            self.assertEqual(module.capture_monitor.retries, 0)
            self.assertEqual(module.capture_monitor.total, 2)
            for now, reply in [(43, 'retried'), (58, 60), (62, 64), (66, 'retried'), (81, None)]:
                self.assertEqual(poll(now, reply)['state'], 'ready')
            self.assertIn('abcdefghijk 64 0', run.call_args.args[0][-1])
            self.assertEqual(poll(96, None)['state'], 'source-error')
            self.assertEqual(module.capture_monitor.total, 4)
            module.capture_lease = 'next'
            self.assertEqual(poll(97, 0)['reloads'], 0)
            self.assertEqual(poll(102, 'native-error')['state'], 'source-error')

    def test_idle_source_yields_to_playback_and_pending_controls(self):
        proc = Mock()
        proc.poll.return_value = None
        with patch.object(module, 'source_video_id', 'abcdefghijk'), \
                patch.object(module, 'source_idle_at', 100), patch.object(module, 'source_resume_at', None), \
                patch.object(module, 'capture_process', proc), patch.object(module, 'capture_controls_pending', 1), \
                patch.object(module, 'unload_idle_video', return_value=42) as unload:
            module.check_idle_source(101)
            self.assertEqual(module.source_idle_at, 100)
            module.capture_controls_pending = 0
            module.check_idle_source(102)
            self.assertEqual(module.source_idle_at, 222)
            proc.poll.return_value = 0
            module.check_idle_source(221)
            unload.assert_not_called()
            module.check_idle_source(222)
            unload.assert_called_once_with('abcdefghijk')
            self.assertEqual(module.source_resume_at, 42)
            self.assertIsNone(module.source_idle_at)
            module.check_idle_source(500)
            unload.assert_called_once()

    def test_unload_checks_current_page_and_confirms_blank(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        browser = Mock()
        browser.script.return_value = None
        self.assertIsNone(feed['unload_video'](browser, 'abcdefghijk'))
        self.assertNotIn('WebDriver:GetCurrentURL', [call.args[0] for call in browser.call.call_args_list])

        browser.reset_mock()
        browser.script.return_value = 0
        browser.call.return_value = {'value': 'about:blank'}
        self.assertEqual(feed['unload_video'](browser, 'abcdefghijk'), 0)
        self.assertIn('WebDriver:GetCurrentURL', [call.args[0] for call in browser.call.call_args_list])
        self.assertEqual(browser.call.call_args.args[0], 'WebDriver:DeleteSession')

    def test_play_reopens_an_unloaded_source_at_its_bookmark(self):
        server = module.http.server.ThreadingHTTPServer(('127.0.0.1', 0), module.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        request = urllib.request.Request(f'http://127.0.0.1:{server.server_port}/capture/control',
            data=json.dumps(dict(action='play', videoId='abcdefghijk', lease='a'*32)).encode(),
            headers={'Origin':'http://127.0.0.1:5173','Content-Type':'application/json'})
        with patch.multiple(module, source_video_id='abcdefghijk', source_owner='a'*32, capture_lease=None), \
                patch.object(module, 'source_resume_at', 42), patch.object(module, 'source_idle_at', None), \
                patch.object(module, 'wait_for_blank_title') as blank, patch.object(module, 'open_source') as reopen, \
                patch.object(module, 'ensure_source_playing', return_value=True) as play, \
                patch.object(module, 'confirm_source_position', return_value=True) as position:
            with urllib.request.urlopen(request, timeout=3) as response:
                self.assertTrue(json.load(response)['positionConfirmed'])
            blank.assert_called_once_with(timeout=1)
            reopen.assert_called_once_with('abcdefghijk', 42)
            play.assert_called_once_with('abcdefghijk')
            position.assert_called_once_with('abcdefghijk', 42)
            self.assertIsNone(module.source_resume_at)
            self.assertIsNotNone(module.source_idle_at)

    def test_resume_position_is_bounded_and_quoted_in_the_navigation_command(self):
        url = 'https://www.youtube.com/watch?v=abcdefghijk&t=42'
        with patch.object(module, 'HOP', ''):
            self.assertEqual(shlex.split(module.control_commands('open', 'abcdefghijk', 42)[5])[-1], url)
        with patch.object(module, 'HOP', 'ssh vm '):
            outer = shlex.split(module.control_commands('open', 'abcdefghijk', 42)[5])[-1]
            self.assertEqual(outer, shlex.quote(url))
            self.assertEqual(shlex.split(outer), [url])
        for invalid in ('42', -1, 604801, True):
            with self.assertRaises(ValueError):
                module.control_commands('open', 'abcdefghijk', invalid)

    def test_resume_confirmation_checks_the_reported_position(self):
        positions = [Mock(returncode=0, stdout=b'unavailable'), Mock(returncode=0, stdout=b'43000000')]
        with patch.object(module.subprocess, 'run', side_effect=positions) as run, patch.object(module.time, 'sleep'):
            self.assertTrue(module.confirm_source_position('abcdefghijk', 42))
            self.assertTrue(all('position abcdefghijk' in call.args[0][-1] for call in run.call_args_list))
        with patch.object(module.subprocess, 'run', return_value=Mock(returncode=0, stdout=b'12000000')), patch.object(module.time, 'sleep'):
            self.assertFalse(module.confirm_source_position('abcdefghijk', 42))

    def test_fallback_uses_video_id_without_a_title(self):
        ready = Mock(returncode=0, stdout=b'"ready"')
        with patch.object(module.subprocess, 'run', return_value=ready) as run, \
                patch.object(module, 'wait_for_blank_title'), patch.object(module.time, 'sleep'), \
                patch.object(module, 'native_relay', None), patch.object(module.time, 'monotonic', side_effect=[0, 21]):
            module.open_source('abcdefghijk', 0, live=True)
            self.assertTrue(run.call_args.args[0][-1].endswith('source-ready abcdefghijk'))

    def test_navigation_rejects_mismatch_and_untrusted_helper_output(self):
        for result in (b'"source-mismatch"', b'"no-video"', b'not-json'):
            with patch.object(module.subprocess, 'run', return_value=Mock(returncode=0, stdout=result)):
                with self.assertRaises(OSError):
                    module.wait_for_source_video('abcdefghijk')
        with self.assertRaises(ValueError):
            module.wait_for_source_video('../invalid')

    def test_blank_readiness_requires_a_blank_browser_title(self):
        matching = Mock(returncode=0, stdout=b'Mozilla Firefox\n')
        with patch.object(module.subprocess, 'run', return_value=matching):
            module.wait_for_blank_title(timeout=1)

    def test_ensure_source_plays_without_toggling_an_existing_session(self):
        with patch.object(module.subprocess, 'run', return_value=Mock(returncode=0, stdout=b'playing')) as run:
            self.assertTrue(module.ensure_source_playing('abcdefghijk'))
            self.assertEqual(run.call_count, 1)
        with self.assertRaises(ValueError): module.ensure_source_playing('invalid')

    def test_ensure_source_waits_for_delayed_session_before_toggle(self):
        unavailable = Mock(returncode=0, stdout=b'unavailable')
        playing = Mock(returncode=0, stdout=b'playing')
        with patch.object(module.subprocess, 'run', side_effect=[unavailable, unavailable, playing]) as run, patch.object(module.time, 'sleep'):
            self.assertTrue(module.ensure_source_playing('abcdefghijk'))
            self.assertEqual(run.call_count, 3)
            self.assertTrue(all('ensure-play' in call.args[0][-1] for call in run.call_args_list))

    def test_watch_progress_requires_movement_and_only_asks_to_play_once(self):
        feed = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools' / 'vm_youtube_feed.py'))
        for samples, expected in [([1.0] * 7, 'buffering'), (['paused'] * 7, 'paused'),
                                  (['paused', 1.0, 1.2], 'playing'), ([1.0, 'source-mismatch'], 'source-mismatch')]:
            browser = Mock()
            browser.script.side_effect = samples
            with patch.object(feed['time'], 'sleep'):
                self.assertEqual(feed['watch_progress'](browser, 'abcdefghijk'), expected)
            if samples[0] == 'paused':
                self.assertFalse(browser.script.call_args_list[1].args[-1])
            browser.call.assert_called_with('WebDriver:DeleteSession')

    def test_moving_watch_page_skips_media_session_wait_and_toggle(self):
        with patch.object(module, 'VM_LOCAL', True), patch.object(module.subprocess, 'run',
                side_effect=[Mock(returncode=0, stdout=b'unavailable'), Mock(returncode=0, stdout=b'"playing"')]) as run:
            self.assertTrue(module.ensure_source_playing('abcdefghijk'))
            self.assertEqual(run.call_count, 2)
            self.assertIn('watch-progress abcdefghijk', run.call_args.args[0][-1])

    def test_never_toggle_unverified_watch_page(self):
        with patch.object(module, 'VM_LOCAL', True), patch.object(module.time, 'sleep'), \
                patch.object(module.subprocess, 'run', return_value=Mock(returncode=0, stdout=b'"source-mismatch"')) as run:
            with self.assertRaisesRegex(OSError, 'selection changed'):
                module.ensure_source_playing('abcdefghijk')
            self.assertFalse(any('xdotool' in call.args[0][-1] for call in run.call_args_list))

    def test_stop_closes_active_tab_if_pause_is_unavailable(self):
        results = [Mock(returncode=1)] + [Mock(returncode=0)] * 4
        with patch.object(module.subprocess, 'run', side_effect=results) as run, patch.object(module, 'wait_for_blank_title') as ready, patch.object(module.time, 'sleep'):
            self.assertEqual(module.pause_source(), 'closed')
            self.assertEqual(run.call_count, 5)
            self.assertIn('about:blank', run.call_args_list[3].args[0][-1])
            ready.assert_called_once()

    def test_stop_attempts_page_reset_after_pause_times_out(self):
        results = [subprocess.TimeoutExpired('pause', 15)] + [Mock(returncode=0)] * 4
        with patch.object(module.subprocess, 'run', side_effect=results), patch.object(module, 'wait_for_blank_title') as ready, patch.object(module.time, 'sleep'):
            self.assertEqual(module.pause_source(), 'closed')
            ready.assert_called_once()

    def test_capture_is_reused_and_waits_for_new_playlist(self):
        process = Mock()
        process.poll.return_value = None
        with patch.object(module, 'capture_process', process), patch.object(module, 'capture_quality', '360p15'), patch.object(module, 'playlist_ready', return_value=False), patch.object(module.subprocess, 'Popen') as spawn:
            module.start_capture('360p15')
            spawn.assert_not_called()
            self.assertEqual(module.capture_status(), 'starting')
        with patch.object(module, 'capture_process', process), patch.object(module, 'playlist_ready', return_value=True):
            self.assertEqual(module.capture_status(), 'ready')

    def test_refuses_to_overlap_existing_ffmpeg(self):
        with patch.object(module, 'capture_process', None), patch.object(module.subprocess, 'run', return_value=Mock(returncode=0)), patch.object(module.subprocess, 'Popen') as spawn:
            with self.assertRaises(OSError): module.start_capture()
            spawn.assert_not_called()

    def test_active_capture_quality_cannot_change_without_stopping(self):
        process = Mock()
        process.poll.return_value = None
        with patch.object(module, 'capture_process', process), patch.object(module, 'capture_quality', '360p15'):
            with self.assertRaises(OSError): module.start_capture('720p15')

    def test_reused_capture_updates_its_source_marker(self):
        process = Mock()
        process.poll.return_value = None
        token = 'a' * 32
        with patch.object(module, 'capture_process', process), patch.object(module, 'capture_quality', '360p15'), patch.object(module, 'capture_run_id', token), patch.object(module, 'update_capture_source') as update:
            module.start_capture('360p15', 'abcdefghijk')
            update.assert_called_once_with(token, 'abcdefghijk')
        with self.assertRaises(ValueError): module.start_capture('360p15', '../invalid')

    def test_capture_launcher_accepts_video_id_starting_with_dash(self):
        video_id = '-5wpm-gesOY'
        with patch.object(module, 'capture_process', None), patch.object(module.subprocess, 'run', return_value=Mock(returncode=1)), patch.object(module.subprocess, 'Popen') as spawn:
            module.start_capture('720p30', video_id)
        # Exercise the real supervisor parser without launching the encoder.
        argv = spawn.call_args.args[0][1:]
        with patch.object(sys, 'argv', argv), patch('subprocess.run') as launcher:
            runpy.run_path(argv[0], run_name='__main__')
        self.assertIn(video_id.encode(), launcher.call_args.kwargs['input'])

    def test_quality_is_an_explicit_allowlisted_profile(self):
        with patch.object(module, 'capture_process', None), patch.object(module.subprocess, 'run', return_value=Mock(returncode=1)), patch.object(module.subprocess, 'Popen') as spawn, patch.dict(module.os.environ, {'OPENPLAY_CAPTURE_QUALITY': '720p15'}):
            module.start_capture()
            self.assertEqual(spawn.call_args.args[0][-2:], ['--quality', '720p15'])
        with patch.object(module, 'capture_process', None), patch.object(module.subprocess, 'run', return_value=Mock(returncode=1)), patch.object(module.subprocess, 'Popen') as spawn, patch.dict(module.os.environ, {'OPENPLAY_CAPTURE_QUALITY': 'invalid'}):
            with self.assertRaises(ValueError): module.start_capture()
            spawn.assert_not_called()

    def test_long_capture_remains_leased_and_bounded(self):
        script = Path(__file__).resolve().parents[1] / 'tools' / 'start_vm_capture.py'
        args = ['start_vm_capture.py', '--duration', '28800', '--lease-seconds', '75']
        with patch.object(sys, 'argv', args), patch('subprocess.run') as run:
            runpy.run_path(str(script), run_name='__main__')
        wrapper = run.call_args.kwargs['input']
        self.assertIn(b"'-t', '28800'", wrapper)
        self.assertIn(b'ttl = 75', wrapper)
        self.assertEqual(run.call_args.kwargs['timeout'], 28830)
        with patch.object(sys, 'argv', ['start_vm_capture.py', '--duration', '28801']):
            with self.assertRaises(SystemExit): runpy.run_path(str(script), run_name='__main__')

    def test_720p30_profile_uses_full_resolution_and_two_second_gop(self):
        script = Path(__file__).resolve().parents[1] / 'tools' / 'start_vm_capture.py'
        with patch.object(sys, 'argv', ['start_vm_capture.py', '--quality', '720p30']), patch('subprocess.run') as run:
            runpy.run_path(str(script), run_name='__main__')
        wrapper = run.call_args.kwargs['input']
        self.assertIn(b"'-framerate', '30'", wrapper)
        self.assertIn(b"'format=nv12,hwupload'", wrapper)
        self.assertIn(b"'-g', '60'", wrapper)
        self.assertNotIn(b'scale=640:360', wrapper)
        self.assertIn(b"'-maxrate', '3200k'", wrapper)
        self.assertIn(b"'-fps_mode', 'cfr', '-r', '30'", wrapper)

    def test_480p30_profile_scales_on_vaapi_and_caps_the_video_rate(self):
        script = Path(__file__).resolve().parents[1] / 'tools' / 'start_vm_capture.py'
        with patch.object(sys, 'argv', ['start_vm_capture.py', '--quality', '480p30']), patch('subprocess.run') as run:
            runpy.run_path(str(script), run_name='__main__')
        wrapper = run.call_args.kwargs['input']
        self.assertIn(b"'-framerate', '30'", wrapper)
        self.assertIn(b"scale_vaapi=w=854:h=480", wrapper)
        self.assertIn(b"'-c:v', 'h264_vaapi'", wrapper)
        self.assertIn(b"'-maxrate', '2100k'", wrapper)

    def test_expired_viewer_lease_retries_only_the_selected_source(self):
        script = Path(__file__).resolve().parents[1] / 'tools' / 'start_vm_capture.py'
        args = ['start_vm_capture.py', '--duration', '90', '--lease-seconds', '10', '--video-id', 'abcdefghijk']
        with patch.object(sys, 'argv', args), patch('subprocess.run') as launcher:
            runpy.run_path(str(script), run_name='__main__')
        wrapper = launcher.call_args.kwargs['input'].decode()
        with tempfile.TemporaryDirectory() as tmp:
            wrapper = wrapper.replace('/dev/shm/openplay-live', tmp.replace('\\', '/'))
            proc = Mock(pid=123, returncode=0)
            proc.poll.side_effect = [None, 0]
            attempts = [Mock(returncode=0, stdout=b'unavailable\n'), Mock(returncode=0, stdout=b'ok\n')]
            with patch('subprocess.Popen', return_value=proc), patch('subprocess.run', side_effect=attempts) as pause, patch('os.path.getmtime', return_value=0), patch('time.time', return_value=100), patch('time.sleep'), patch('signal.SIGHUP', 1, create=True), patch('signal.signal'):
                with self.assertRaises(SystemExit) as exited:
                    exec(compile(wrapper, '<capture-supervisor>', 'exec'), {})
            self.assertEqual(exited.exception.code, 0)
            self.assertEqual(list(Path(tmp).iterdir()), [])
            self.assertEqual(pause.call_count, 2)
            self.assertTrue(all(call.args[0][-2:] == ['pause-matching', 'abcdefghijk'] for call in pause.call_args_list))

    def test_stop_targets_only_owned_capture(self):
        process = Mock()
        process.poll.return_value = None
        token = 'a' * 32
        with patch.object(module, 'capture_process', process), patch.object(module, 'capture_run_id', token), patch.object(module.subprocess, 'run', return_value=Mock(returncode=0)) as run:
            module.stop_capture()
            args, kwargs = run.call_args
            self.assertTrue(args[0][-1].endswith('python3 - ' + token))
            self.assertIn(b"/dev/shm/openplay-live/' + token + '/stop'", kwargs['input'])
            self.assertIn(b"open(path, 'x').close()", kwargs['input'])
            process.wait.assert_called_once_with(timeout=20)

    def test_stop_does_not_report_success_if_supervisor_is_still_running(self):
        process = Mock()
        process.poll.return_value = None
        process.wait.side_effect = subprocess.TimeoutExpired('capture', 20)
        with patch.object(module, 'capture_process', process), patch.object(module, 'capture_run_id', 'a' * 32), patch.object(module.subprocess, 'run', return_value=Mock(returncode=0)):
            with self.assertRaisesRegex(OSError, 'still stopping'):
                module.stop_capture()

    @unittest.skipUnless(sys.platform.startswith('linux'), 'requires Linux supervisor and signals')
    def test_supervisor_reaps_the_encoder_and_spool_on_stop(self):
        script = Path(__file__).resolve().parents[1] / 'tools' / 'start_vm_capture.py'
        run_id = 'e' * 32
        args = ['start_vm_capture.py', '--duration', '30', '--run-id', run_id]
        with patch.object(sys, 'argv', args), patch('subprocess.run') as launcher:
            runpy.run_path(str(script), run_name='__main__')

        for action in ('stop marker', 'SIGTERM'):
            with self.subTest(action=action), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                spool = root / 'spool' / run_id
                encoder = root / 'ffmpeg'
                # Exercise the real stop deadlines with a child that ignores
                # both graceful signals for the marker case.
                encoder.write_text(
                    '#!/usr/bin/env python3\nimport pathlib, signal, sys, time\n'
                    + ('signal.signal(signal.SIGINT, signal.SIG_IGN)\n'
                       'signal.signal(signal.SIGTERM, signal.SIG_IGN)\n' if action == 'stop marker' else '')
                    + 'pathlib.Path(sys.argv[-1]).with_name("ready").touch()\n'
                      'while True: time.sleep(1)\n',
                    encoding='utf-8',
                )
                encoder.chmod(0o700)
                wrapper = launcher.call_args.kwargs['input'].decode()
                wrapper = wrapper.replace('/dev/shm/openplay-live', str(root / 'spool'))
                env = {**os.environ, 'PATH': tmp + os.pathsep + os.environ['PATH']}
                proc = subprocess.Popen([sys.executable, '-c', wrapper], env=env,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                encoder_pid = None
                try:
                    until = time.monotonic() + 4
                    while proc.poll() is None and time.monotonic() < until:
                        if (spool / 'ready').exists() and (spool / 'encoder.pid').exists():
                            encoder_pid = int((spool / 'encoder.pid').read_text())
                            break
                        time.sleep(0.025)
                    self.assertIsNotNone(encoder_pid, 'The fixture encoder did not start')
                    if action == 'stop marker':
                        (spool / 'stop').touch()
                    else:
                        proc.send_signal(signal.SIGTERM)
                    self.assertEqual(proc.wait(timeout=9), 0)
                    self.assertFalse(spool.exists())
                    with self.assertRaises(ProcessLookupError):
                        os.kill(encoder_pid, 0)
                finally:
                    if proc.poll() is None:
                        if encoder_pid is not None:
                            try:
                                os.kill(encoder_pid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass
                        proc.kill()
                        proc.wait(timeout=3)

    def test_stop_rejects_invalid_identity(self):
        process = Mock()
        process.poll.return_value = None
        with patch.object(module, 'capture_process', process), patch.object(module, 'capture_run_id', '../invalid'), patch.object(module.subprocess, 'run') as run:
            with self.assertRaises(OSError): module.stop_capture()
            run.assert_not_called()

    def test_stop_reports_unavailable_source_without_hiding_encoder_success(self):
        server = module.http.server.ThreadingHTTPServer(('127.0.0.1', 0), module.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with patch.object(module, 'source_owner', 'a'*32), patch.object(module, 'stop_capture'), \
                patch.object(module, 'pause_source', side_effect=OSError('no media session')):
            req = urllib.request.Request(f'http://127.0.0.1:{server.server_port}/capture/stop',
                data=json.dumps(dict(lease='a'*32)).encode(),
                headers={'Origin':'http://127.0.0.1:5173', 'Content-Type':'application/json'})
            with urllib.request.urlopen(req, timeout=3) as response:
                self.assertEqual(json.load(response), {'ok': True, 'sourcePaused': False})

    @unittest.skipUnless(sys.platform.startswith('linux'), 'requires POSIX signal delivery')
    def test_adapter_sigterm_finishes_the_running_capture_before_exit(self):
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        program = """
import importlib.util, pathlib, sys
spec = importlib.util.spec_from_file_location('adapter', sys.argv[1])
adapter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(adapter)
adapter.capture_status = lambda: 'ready'
adapter.stop_capture = lambda: pathlib.Path(sys.argv[3]).write_text('stopped')
adapter.serve(int(sys.argv[2]))
"""
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / 'stopped'
            args = [sys.executable, '-c', program, module.__file__, str(port), str(marker)]
            proc = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                until = time.monotonic() + 4
                while proc.poll() is None and time.monotonic() < until:
                    try:
                        with urllib.request.urlopen(f'http://127.0.0.1:{port}/capture/status', timeout=0.3) as result:
                            self.assertEqual(json.load(result), {'state': 'ready'})
                        break
                    except OSError:
                        time.sleep(0.025)
                else:
                    self.fail('The adapter did not start')
                proc.send_signal(signal.SIGTERM)
                self.assertEqual(proc.wait(timeout=4), 0)
                self.assertEqual(marker.read_text(), 'stopped')
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=3)

    def test_stale_capture_lease_cannot_stop_a_new_selection(self):
        server = module.http.server.ThreadingHTTPServer(('127.0.0.1', 0), module.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def post(action, body):
            req = urllib.request.Request(f'http://127.0.0.1:{server.server_port}/capture/{action}',
                data=json.dumps(body).encode(), headers={
                    'Origin': 'http://127.0.0.1:5173', 'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=3) as response:
                return json.load(response)

        with patch.multiple(module, capture_lease=None, source_owner=None, source_video_id=None, source_preferences={}), \
                patch.object(module, 'open_source'), patch.object(module, 'require_video_fullscreen'), \
                patch.object(module, 'start_capture'), patch.object(module, 'ensure_source_playing', return_value=True), \
                patch.object(module, 'stop_capture') as stop, \
                patch.object(module, 'pause_source', side_effect=[OSError('busy'), 'paused']) as pause:
            first, second = 'a'*32, 'b'*32
            post('control', dict(action='open', lease=first, videoId='abcdefghijk', title='A\u00a0B'))
            post('control', dict(action='open', lease=second, videoId='lmnopqrstuv', title='👩\u200d👧', startAt=55))
            self.assertEqual(module.capture_monitor.position, 55)
            for action, fields in [('control', {'action': 'play'}), ('start', {})]:
                for stale, video in [(first, 'abcdefghijk'), (second, 'abcdefghijk')]:
                    with self.assertRaises(urllib.error.HTTPError) as denied:
                        post(action, dict(fields, lease=stale, videoId=video))
                    self.assertEqual(denied.exception.code, 409)
                    denied.exception.close()
            post('control', dict(action='play', lease=second, videoId='lmnopqrstuv'))
            self.assertFalse(post('stop', {'lease': first})['released'])
            self.assertEqual(post('start', dict(lease=second, videoId='lmnopqrstuv'))['lease'], second)
            with self.assertRaises(urllib.error.HTTPError) as missing:
                post('stop', {})
            self.assertEqual(missing.exception.code, 400)
            missing.exception.close()
            self.assertNotEqual(first, second)
            with patch.object(module.subprocess, 'run', return_value=Mock(returncode=0)) as run:
                for fields, code in [({}, 400), ({'lease': first}, 409)]:
                    with self.assertRaises(urllib.error.HTTPError) as error:
                        post('control', {'action': 'forward', **fields})
                    self.assertEqual(error.exception.code, code)
                    error.exception.close()
                run.assert_not_called()
                post('control', {'action': 'back', 'lease': second})
                run.assert_called_once()
            self.assertFalse(post('stop', {'lease': first})['released'])
            stop.assert_not_called()
            pause.assert_not_called()
            self.assertFalse(post('stop', {'lease': second})['sourcePaused'])
            self.assertTrue(post('stop', {'lease': second})['sourcePaused'])
            self.assertFalse(post('stop', {'lease': second})['released'])
            self.assertEqual(stop.call_count, 2)
            self.assertEqual(pause.call_count, 2)

    def test_inactive_media_requests_do_not_open_a_worker(self):
        server = module.http.server.ThreadingHTTPServer(('127.0.0.1', 0), module.Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f'http://127.0.0.1:{server.server_port}/capture/'
        with patch.object(module, 'capture_process', None), patch.object(module.media_reader, 'read') as read:
            for name in ('index.m3u8', 'init.mp4', 'seg00000.m4s'):
                with self.assertRaises(urllib.error.HTTPError) as rejected:
                    urllib.request.urlopen(url + name, timeout=3)
                self.assertEqual(rejected.exception.code, 404)
            read.assert_not_called()

    def test_stdio_worker_reads_only_the_selected_run(self):
        worker = Path(__file__).resolve().parents[1] / 'tools' / 'vm_capture_reader.py'
        first, second = 'a' * 32, 'b' * 32
        with tempfile.TemporaryDirectory() as tmp:
            for token in (first, second):
                directory = Path(tmp) / token
                directory.mkdir()
                (directory / 'init.mp4').write_bytes(token[:1].encode())
                (directory / 'index.m3u8').write_bytes(b'#EXTM3U\n')
                (directory / 'lease').touch()
            payload = ''.join(json.dumps(item) + '\n' for item in [
                {'name': 'init.mp4', 'token': first},
                {'name': 'init.mp4', 'token': second},
                {'name': 'init.mp4'},
                {'name': 'index.m3u8', 'token': second},
                {'name': 'ready', 'token': first},
                {'name': 'ready', 'token': second},
            ])
            (Path(tmp) / first / 'index.m3u8').write_bytes(b'#EXTM3U\n#EXTINF:2,\na\n#EXTINF:2,\nb\n')
            (Path(tmp) / first / 'lease').unlink()
            source = worker.read_text().replace(repr('/dev/shm/openplay-live/'), repr(tmp + '/'))
            result = subprocess.run([sys.executable, '-c', source], input=payload.encode(),
                                    capture_output=True, check=True, timeout=5)
            stream = io.BytesIO(result.stdout)
            self.assertEqual([module.read_packet(stream) for _ in range(6)],
                             [b'a', b'b', None, b'#EXTM3U\n', b'1', b'0'])

    def test_stdio_reader_rejects_paths_and_invalid_lease_ids(self):
        requests = [{'name': '../secret'}, {'name': '/etc/passwd'},
                    {'name': 'index.m3u8', 'token': '../invalid'}, {'name': 'seg00001.m4s/../../secret'}]
        worker = Path(__file__).resolve().parents[1] / 'tools' / 'vm_capture_reader.py'
        payload = ''.join(json.dumps(item) + '\n' for item in requests)
        result = subprocess.run([sys.executable, str(worker)], input=payload.encode(),
                                capture_output=True, check=True, timeout=5)
        stream = io.BytesIO(result.stdout)
        self.assertEqual([module.read_packet(stream) for _ in requests], [None] * len(requests))

    def test_native_resume_requires_matching_playing_tracks(self):
        with patch.object(module, 'native_relay', Mock(video_id='abcdefghijk')), \
                patch.object(module, 'native_command', side_effect=[False, 80.2]) as command, \
                patch.object(module.time, 'sleep'):
            self.assertFalse(module.confirm_source_position('lmnopqrstuv', 80))
            command.assert_not_called()
            self.assertTrue(module.confirm_source_position('abcdefghijk', 80))
            self.assertEqual(command.call_count, 2)

    def test_source_pause_is_explicit_and_rejects_ambiguous_sessions(self):
        spec = importlib.util.spec_from_file_location('source_control', Path(__file__).resolve().parents[1]/'tools'/'vm_source_control.py')
        source = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(source)
        with patch.object(source.sys, 'argv', ['source', 'pause']), patch.object(source, 'find_session_bus', return_value='test'), patch.object(source, 'call', side_effect=["(['org.mpris.MediaPlayer2.firefox.test'],)", '()']) as call:
            source.main()
            self.assertIn('org.mpris.MediaPlayer2.Player.Pause', call.call_args.args)
        with patch.object(source.sys, 'argv', ['source', 'pause']), patch.object(source, 'find_session_bus', return_value='test'), patch.object(source, 'call', return_value="(['org.mpris.MediaPlayer2.firefox.a', 'org.mpris.MediaPlayer2.firefox.b'],)") as call:
            with self.assertRaises(RuntimeError): source.main()
            self.assertEqual(call.call_count, 1)

    def test_source_play_does_not_control_wrong_video(self):
        spec = importlib.util.spec_from_file_location('source_control', Path(__file__).resolve().parents[1]/'tools'/'vm_source_control.py')
        source = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(source)
        calls = ["(['org.mpris.MediaPlayer2.firefox.test'],)", "({'xesam:url': 'https://www.youtube.com/watch?v=other_video'},)"]
        with patch.object(source.sys, 'argv', ['source', 'ensure-play', 'abcdefghijk']), patch.object(source, 'find_session_bus', return_value='test'), patch.object(source, 'call', side_effect=calls) as call, patch('builtins.print'):
            source.main()
            self.assertEqual(call.call_count, 2)

    def test_idle_pause_only_targets_matching_video(self):
        spec = importlib.util.spec_from_file_location('source_control', Path(__file__).resolve().parents[1]/'tools'/'vm_source_control.py')
        source = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(source)
        names = "(['org.mpris.MediaPlayer2.firefox.test'],)"
        with patch.object(source.sys, 'argv', ['source', 'pause-matching', 'abcdefghijk']), patch.object(source, 'find_session_bus', return_value='test'), patch.object(source, 'call', side_effect=[names, "({'xesam:url': 'https://www.youtube.com/watch?v=other_video'},)"]) as call, patch('builtins.print'):
            source.main()
            self.assertEqual(call.call_count, 2)
        with patch.object(source.sys, 'argv', ['source', 'pause-matching', 'abcdefghijk']), patch.object(source, 'find_session_bus', return_value='test'), patch.object(source, 'call', side_effect=[names, "({'xesam:url': 'https://www.youtube.com/watch?v=abcdefghijk'},)", '()']) as call, patch('builtins.print'):
            source.main()
            self.assertIn('org.mpris.MediaPlayer2.Player.Pause', call.call_args.args)

if __name__ == '__main__': unittest.main()
