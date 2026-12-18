"""Private stdio worker run inside the VM browser container.

Only serves the bounded rolling HLS files; it does not listen on a network port.
"""
import json
import os
import re
import sys

ROOT = '/dev/shm/openplay-live/'
LIMIT = 8 * 1024 * 1024

for line in sys.stdin:
    try:
        request = json.loads(line)
        name = request['name']
        probe = name == 'ready'
        if probe:
            name = 'index.m3u8'
        token = request.get('token')
        if not isinstance(name, str) or not re.fullmatch(r'(?:index\.m3u8|init\.mp4|seg\d{5}\.m4s)', name):
            raise ValueError('invalid name')
        if not isinstance(token, str) or not re.fullmatch(r'[0-9a-f]{32}', token):
            raise ValueError('invalid token')
        directory = ROOT + token + '/'
        with open(directory + name, 'rb') as f:
            data = f.read(LIMIT + 1)
        if len(data) > LIMIT:
            raise ValueError('file too large')
        if probe:
            # Health polls must never keep an abandoned stream alive.
            data = b'1' if data.count(b'#EXTINF:') >= 2 else b'0'
        elif name == 'index.m3u8':
            os.utime(directory + 'lease', None)
    except (KeyError, ValueError, TypeError, OSError):
        data = None
    out = sys.stdout.buffer
    out.write((-1 if data is None else len(data)).to_bytes(4, 'big', signed=True))
    if data:
        out.write(data)
    out.flush()
