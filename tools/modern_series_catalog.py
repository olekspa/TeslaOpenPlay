import concurrent.futures
import datetime
import http.server
import json
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

STATE = pathlib.Path('/var/lib/gelato-premieres')
CATALOG = 'popular-season-premieres-2026'
NAME = 'Modern TV · 2020 onwards'
BASE = (STATE / 'upstream').read_text().strip().rsplit('/manifest.json', 1)[0]
OUTPUT = STATE / 'catalog.json'
SEARCH = 'modern-series-search'
FLOOR = 2020
PIN = 'tmdb:255570'


def fetch(path):
    with urllib.request.urlopen(BASE + path, timeout=12) as response:
        return json.load(response)


def year(item):
    raw = str(item.get('releaseInfo') or item.get('year') or item.get('released') or '')
    return int(raw[:4]) if raw[:4].isdigit() else 0


def modern(item):
    if not FLOOR <= year(item) <= datetime.date.today().year:
        return False
    genres = item.get('genres') or item.get('genre') or []
    return not {'Talk', 'Soap', 'News', 'Talk-Show'}.intersection(genres)


def lookup(term):
    url = 'https://v3-cinemeta.strem.io/catalog/series/top/search='
    with urllib.request.urlopen(url + urllib.parse.quote(term, safe='') + '.json', timeout=5) as response:
        return [m for m in json.load(response)['metas'] if modern(m) and re.fullmatch(r'tt\d+',m.get('id',''))]


def detail(key):
    if not re.fullmatch(r'tt\d+|tmdb:\d+', key):
        return None
    try:
        item = fetch('/meta/series/' + key + '.json')['meta']
        if not modern(item) or item.get('type')!='series':
            return None
        item.pop('videos', None)
        return item
    except (OSError, ValueError, KeyError, TypeError):
        return None


def search(term):
    # Use the configured source's canonical IDs so opening a hit reuses library entries.
    try:
        hits = lookup(term)[:8]
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            return [m for m in pool.map(detail,[x['id'] for x in hits]) if m]
    except (OSError, ValueError, KeyError):
        return []


def refresh():
    catalogs = {c['name']: c['id'] for c in fetch('/manifest.json')['catalogs'] if c['type']=='series'}
    candidates = {}
    for name, genre, pages in [('Trending','',10),('Popular','',14),('COMBINED_STREAMING','',1),
                               ('Popular','Crime',10),('Popular','Mystery',10),('Popular','Drama',6)]:
        for page in range(pages):
            params = {}
            if genre:
                params['genre'] = genre
            if page:
                params['skip'] = page*20
            suffix = '/' + urllib.parse.urlencode(params) if params else ''
            try:
                batch = fetch('/catalog/series/'+catalogs[name]+suffix+'.json')['metas']
            except (KeyError,OSError,ValueError):
                continue
            if not batch:
                break
            for m in batch:
                if modern(m):
                    if str(m.get('moviedb_id','')).isdigit():
                        m['id'] = 'tmdb:' + str(m['moviedb_id'])
                    candidates.setdefault(m['id'],m)
    # Supplement ranking feeds with scripted British series and a rolling UK broadcast sample.
    seeds = ['The Responder','Blue Lights','The Gold','The Long Shadow','Sherwood',
             'The Day of the Jackal','Criminal Record','The Capture','The Tower',
             'Ludwig','The Marlow Murder Club','The Chelsea Detective','Vigil',
             'The Devil’s Hour','Slow Horses','A Thousand Blows','The Gathering',
             'The Night Caller','The Sixth Commandment','The Pembrokeshire Murders']
    priority = [PIN]
    for name in seeds:
        try:
            hits = lookup(name)
            priority.extend(m['id'] for m in hits if m['name'].casefold()==name.casefold())
        except (OSError, ValueError, KeyError):
            continue
    for days in range(7):
        day = datetime.date.today()-datetime.timedelta(days=days)
        try:
            with urllib.request.urlopen('https://api.tvmaze.com/schedule?country=GB&date='+str(day),timeout=6) as r:
                for ep in json.load(r):
                    show = ep.get('show') or {}
                    imdb = (show.get('externals') or {}).get('imdb')
                    if imdb and show.get('type')=='Scripted' and (show.get('premiered') or '')[:4]>=str(FLOOR):
                        priority.append(imdb)
        except (OSError, ValueError, KeyError):
            continue
    def rank(m):
        genres = m.get('genres') or m.get('genre') or []
        return ('United Kingdom' in str(m.get('country')), year(m)>=2024,
                bool(set(genres)&{'Crime','Thriller','Mystery'}),year(m))
    keys = list(dict.fromkeys(priority+[x['id'] for x in sorted(candidates.values(), key=rank,reverse=True)]))
    unique = {}
    def resolve(key):
        # Feed metadata with a canonical ID needs no separate episode tree download.
        hit = candidates.get(key)
        if key != PIN and key.startswith('tmdb:') and hit and hit.get('type')=='series':
            return hit
        return detail(key)
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        for item in pool.map(resolve,keys[:520]):
            if item:
                unique.setdefault(item['id'],item)
    if PIN not in unique or len(unique)<150:
        raise SystemExit('Incomplete catalog, keeping last good copy')
    staged = OUTPUT.with_suffix('.tmp')
    staged.write_text(json.dumps({'metas':list(unique.values())},ensure_ascii=False))
    staged.replace(OUTPUT)
    print(len(unique),'modern series from',len(keys),'candidates',flush=True)


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass
    def do_GET(self):
        path = self.path
        try:
            p = urllib.parse.urlsplit(path)
            if p.scheme or p.netloc or not p.path.startswith('/') or '..' in urllib.parse.unquote(p.path).split('/'):
                self.send_error(400)
                return
            if path == '/manifest.json':
                value = fetch(path)
                value['catalogs'].append({'id': CATALOG, 'type': 'series', 'name': NAME, 'extra': [{'name': 'skip', 'isRequired': False}]})
                value['catalogs'].insert(0,{'id':SEARCH, 'type':'series','name':'Series search','extra':[{'name':'search','isRequired':True}]})
            elif p.path.startswith('/catalog/series/'+SEARCH+'/'):
                params=urllib.parse.parse_qs(p.path.split('/')[-1].removesuffix('.json'))
                term=params.get('search',[''])[0].strip()
                value={'metas':search(term) if 1<=len(term)<=180 and params.get('skip',['0'])[0]=='0' else []}
            elif p.path.startswith('/catalog/series/' + CATALOG):
                match = re.fullmatch('/catalog/series/' + CATALOG + r'(?:/skip=(\d+))?\.json', p.path)
                if not match:
                    self.send_error(404)
                    return
                start = int(match[1] or 0)
                value = {'metas': json.loads(OUTPUT.read_text())['metas'][start:start + 100]}
            elif p.path.split('/')[1] in ('catalog', 'meta', 'stream', 'subtitles', 'addon_catalog'):
                value = fetch(path)
            else:
                self.send_error(404)
                return
            data = json.dumps(value, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except urllib.error.HTTPError as error:
            self.send_error(error.code)
        except (OSError, ValueError, KeyError):
            self.send_error(502)

if sys.argv[1:] == ['refresh']:
    refresh()
else:
    http.server.ThreadingHTTPServer(('127.0.0.1', 18766), Handler).serve_forever()
