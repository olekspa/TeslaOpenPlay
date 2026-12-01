"""Private stdio worker run inside the VM browser container.

Only serves the bounded rolling HLS files; it does not listen on a network port.
"""
import base64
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
        if name == 'index.m3u8':
            os.utime(directory + 'lease', None)
        response = {'data': base64.b64encode(data).decode('ascii')}
    except (KeyError, ValueError, TypeError, OSError):
        response = {'error': 'unavailable'}
    print(json.dumps(response, separators=(',', ':')), flush=True)
