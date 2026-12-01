"""Control the dedicated Firefox session through its MPRIS interface.

No account, media metadata, or browser profile data is returned.
"""
import ast
import os
import re
import subprocess
import sys


def find_session_bus():
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            with open('/proc/' + pid + '/cmdline', 'rb') as f:
                command = f.read().split(b'\0')
            if not command or not command[0].endswith(b'/firefox') or b'-contentproc' in command:
                continue
            with open('/proc/' + pid + '/environ', 'rb') as f:
                env = dict(part.split(b'=', 1) for part in f.read().split(b'\0') if b'=' in part)
            if b'DBUS_SESSION_BUS_ADDRESS' in env:
                return env[b'DBUS_SESSION_BUS_ADDRESS'].decode()
        except OSError:
            continue
    raise RuntimeError('Firefox session bus unavailable')


def call(*args):
    return subprocess.run(['gdbus', 'call', '--session', *args], capture_output=True,
                          text=True, check=True, timeout=5).stdout


def main():
    args = sys.argv[1:]
    matched_actions = ('ensure-play', 'pause-matching', 'position')
    if args != ['pause'] and not (len(args) == 2 and args[0] in matched_actions and re.fullmatch(r'[A-Za-z0-9_-]{11}', args[1])):
        raise ValueError('unsupported action')
    os.environ['DBUS_SESSION_BUS_ADDRESS'] = find_session_bus()
    result = call('--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus',
                  '--method', 'org.freedesktop.DBus.ListNames')
    names = [name for name in ast.literal_eval(result)[0] if name.startswith('org.mpris.MediaPlayer2.firefox')]
    if len(names) != 1:
        if args[0] in matched_actions:
            print('unavailable')
            return
        raise RuntimeError('Firefox media session is unavailable or ambiguous')
    common = ['--dest', names[0], '--object-path', '/org/mpris/MediaPlayer2']
    if args[0] in matched_actions:
        metadata = call(*common, '--method', 'org.freedesktop.DBus.Properties.Get',
                        'org.mpris.MediaPlayer2.Player', 'Metadata')
        if not re.search(r'watch\?v=' + args[1] + r'(?![A-Za-z0-9_-])', metadata):
            print('unavailable')
            return
        if args[0] == 'position':
            value = call(*common, '--method', 'org.freedesktop.DBus.Properties.Get',
                         'org.mpris.MediaPlayer2.Player', 'Position')
            match = re.fullmatch(r'\(<(?:int64 )?(\d+)>,\)\s*', value)
            print(match[1] if match else 'unavailable')
        elif args[0] == 'pause-matching':
            call(*common, '--method', 'org.mpris.MediaPlayer2.Player.Pause')
            print('ok')
        else:
            call(*common, '--method', 'org.mpris.MediaPlayer2.Player.Play')
            status = call(*common, '--method', 'org.freedesktop.DBus.Properties.Get',
                          'org.mpris.MediaPlayer2.Player', 'PlaybackStatus')
            print('playing' if "'Playing'" in status else 'unavailable')
    else:
        call(*common, '--method', 'org.mpris.MediaPlayer2.Player.Pause')
        print('ok')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, SyntaxError):
        sys.exit(1)
