import concurrent.futures
import datetime
import difflib
import http.server
import json
import pathlib
import re
import sqlite3
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

STATE = pathlib.Path('/var/lib/gelato-premieres')
CATALOG = 'popular-season-premieres-2026'
NAME = 'Modern TV · 2020 onwards'
DATABASE = pathlib.Path('/var/lib/jellyfin/data/jellyfin.db')
OUTPUT = STATE / 'catalog.json'
SEARCH = 'modern-series-search'
FLOOR = 2020
PIN = 'tmdb:255570'


def fetch(path, timeout=12):
    base = (STATE / 'upstream').read_text().strip().rsplit('/manifest.json', 1)[0]
    with urllib.request.urlopen(base + path, timeout=timeout) as response:
        return json.load(response)


def year(item):
    raw = str(item.get('releaseInfo') or item.get('year') or item.get('released') or '')
    return int(raw[:4]) if raw[:4].isdigit() else 0


def modern(item):
    if not FLOOR <= year(item) <= datetime.date.today().year:
        return False
    genres = item.get('genres') or item.get('genre') or []
    return not {'Talk', 'Soap', 'News', 'Talk-Show'}.intersection(genres)


def lookup(term, timeout=5, *, discovery=True):
    url = 'https://v3-cinemeta.strem.io/catalog/series/top/search='
    with urllib.request.urlopen(url + urllib.parse.quote(term, safe='') + '.json', timeout=timeout) as response:
        return [m for m in json.load(response)['metas'] if (not discovery or modern(m)) and re.fullmatch(r'tt\d+',m.get('id',''))]


def detail(key, timeout=12, *, discovery=True):
    if not re.fullmatch(r'tt\d+|tmdb:\d+', key):
        return None
    try:
        item = fetch('/meta/series/' + key + '.json', timeout=timeout)['meta']
        if (discovery and not modern(item)) or item.get('type')!='series':
            return None
        item.pop('videos', None)
        return item
    except (OSError, ValueError, KeyError, TypeError):
        return None


def words(text):
    folded = unicodedata.normalize('NFKD', str(text or '').casefold())
    return ' '.join(re.findall(r'[^\W_]+', ''.join(c for c in folded if not unicodedata.combining(c))))


ALIASES = {
    'tmdb:255570': ['Этот город принадлежит нам', 'Это наш город', 'Це наше місто'],
    'tmdb:95396': ['Разделение', 'Розрив', 'Поділ'],
    'tmdb:95480': ['Медленные лошади', 'Повільні коні'],
}


def local_titles():
    # Only use public catalog fields. Jellyfin still applies user access controls.
    db = sqlite3.connect(DATABASE.as_uri()+'?mode=ro', uri=True, timeout=0.35)
    try:
        return db.execute("""SELECT substr(Path,15),Name,OriginalTitle,ProductionYear,
            Genres,ProductionLocations,Studios FROM BaseItems
            WHERE Type='MediaBrowser.Controller.Entities.TV.Series'
            AND Path LIKE 'gelato://stub/%'
            ORDER BY ProductionYear DESC, CommunityRating DESC""").fetchall()
    finally:
        db.close()


def rank(term, row):
    key, name, original, debut, genres, countries, studios = row
    titles = {words(t) for t in [name, original, *ALIASES.get(key, [])] if t}
    if term in titles:
        return 100
    if len(term)<3:
        return 0
    tokens = set(term.split())
    if any(tokens <= set(t.split()) for t in titles):
        return 96
    if any(t.startswith(term) for t in titles):
        return 94
    tags = set(words(f'{debut} {genres or ""} {countries or ""} {studios or ""}').split())
    if 'united kingdom' in words(countries):
        tags.update(words('uk british британский британські британський').split())
    if 'crime' in tags:
        tags.update(('detective','detectives','криминал','детектив','кримінал'))
    if 'thriller' in tags or 'suspense' in tags:
        tags.update(('thriller','thrillers','триллер','трилер'))
    if 'drama' in tags:
        tags.update(('драма','dramas'))
    if tokens <= tags or any(tokens <= tags | set(t.split()) for t in titles):
        return 84
    if 'mystery' in tags and tokens <= tags | {'thriller','thrillers','триллер','трилер'}:
        return 75
    if len(term)>=5:
        score = max((difflib.SequenceMatcher(None,term,t).ratio() for t in titles
                     if abs(len(t)-len(term)) <= 4),default=0)
        if score >= .78:
            return round(score*90)
    return 0


def search(term):
    query = words(term)
    if not query or len(query)>180:
        return []
    try:
        ranked = [(rank(query,row),row[0]) for row in local_titles()]
    except (OSError,sqlite3.Error):
        ranked = []
    ranked.sort(key=lambda entry:-entry[0])
    ids = [key for score,key in ranked if score][:8]
    exact = ranked and ranked[0][0]==100
    if not exact and len(query)>=3 and len(ids)<8:
        try:
            hits = lookup(term, timeout=2.5, discovery=False)
            ids.extend(m['id'] for m in hits[:8])
        except (OSError,ValueError,KeyError,TypeError):
            pass
    # Canonicalize before returning hits so opening a series reuses its library ID.
    found = {}
    # The daily feed already holds resolved metadata for many local matches.
    # Never read private playback URLs or episode lists into a search response.
    try:
        cached = {m['id']: m for m in json.loads(OUTPUT.read_text())['metas']
                  if m.get('released') and m.get('imdb_id') and modern(m)}
    except (OSError, ValueError, KeyError, TypeError):
        cached = {}

    keys = list(dict.fromkeys(ids))[:8]

    def resolve(key):
        # Let the best match survive a cold metadata lookup without extending
        # the wait for every related result.
        return cached.get(key) or detail(key, timeout=6 if key == keys[0] else 2.5, discovery=False)

    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        for item in pool.map(resolve,keys):
            if item:
                found.setdefault(item['id'],item)
    return sorted(found.values(),key=lambda m:words(m.get('name'))!=query)[:8]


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
                # Cold catalog pages can take longer than 12 seconds. Stay under
                # the plugin's 30-second deadline without slowing interactive lookups.
                value = fetch(path, timeout=26 if p.path.startswith('/catalog/') else 12)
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

if __name__ == '__main__':
    if sys.argv[1:] == ['refresh']:
        refresh()
    else:
        http.server.ThreadingHTTPServer(('127.0.0.1', 18766), Handler).serve_forever()
