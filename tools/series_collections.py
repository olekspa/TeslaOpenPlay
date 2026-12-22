#!/usr/bin/python3
"""Refresh only the Jellyfin collections owned by this job. Never delete media."""
import json, pathlib, runpy, urllib.parse, urllib.request


import datetime, re, sqlite3


def archive_group(name, genres, status, latest, cutoff):
    tags = set((genres or '').casefold().split('|'))
    if tags & {'soap', 'soap opera', 'reality', 'talk', 'talk-show', 'news', 'documentary'}:
        return None
    if name.casefold() in {'eastenders','emmerdale','chronicles of the sun','tomorrow is ours',
                           'the queen of flow','good mythical morning','all elite wrestling: dynamite',
                           'jeopardy!', 'taskmaster', 'raw', 'wwe nxt'}:
        return None
    if status == 'Ended':
        return 'Classics'
    if status == 'Continuing' and latest and latest >= cutoff:
        return 'Still Running'


def archive(previous):
    today = datetime.date.today()
    month = (today.month - 1 - 18) % 12 + 1
    year = today.year - (1 if today.month > 6 else 2)
    import calendar
    cutoff = datetime.date(year, month, min(today.day, calendar.monthrange(year, month)[1])).isoformat()
    result = {'Still Running': [], 'Classics': []}
    db = sqlite3.connect('file:/var/lib/jellyfin/data/jellyfin.db?mode=ro', uri=True)
    try:
        rows = db.execute('''SELECT lower(replace(b.Id,'-','')),b.Name,b.Genres,
            json_extract(b.Data,'$.Status'),max(substr(c.PremiereDate,1,10)),substr(b.Path,15)
            FROM BaseItems b LEFT JOIN BaseItems c ON c.SeriesId=b.Id
            AND c.Type='MediaBrowser.Controller.Entities.TV.Episode' AND c.ParentIndexNumber>0
            WHERE b.Type='MediaBrowser.Controller.Entities.TV.Series' AND b.ProductionYear BETWEEN 1 AND 2019
            AND b.Path LIKE 'gelato://stub/%' GROUP BY b.Id ORDER BY b.Name''').fetchall()
    finally:
        db.close()
    for sid,name,genres,status,latest,key in rows:
        # Episodes are stored on demand. Check the feed before assuming a show has gone quiet.
        if not latest or latest < cutoff:
            if archive_group(name,genres,status,cutoff,cutoff) == 'Still Running' and re.fullmatch(r'tmdb:\d+|tt\d+',key):
                try:
                    with urllib.request.urlopen('http://127.0.0.1:18766/meta/series/'+key+'.json',timeout=6) as response:
                        videos = json.load(response)['meta']['videos']
                    latest = max(((v.get('released') or '')[:10] for v in videos if v.get('season')),default='')
                except (OSError,ValueError,KeyError,TypeError):
                    if sid in previous:
                        latest = cutoff
        group = archive_group(name,genres,status,latest,cutoff)
        if group:
            result[group].append(sid)
    return result


def main():
    state = pathlib.Path('/var/lib/openplay-collections')
    state.mkdir(mode=0o700, exist_ok=True)
    registry = state / 'managed.json'
    managed = json.loads(registry.read_text()) if registry.exists() else {}
    sync = runpy.run_path('/usr/local/bin/lentus_vm100_gelato_autosync.py')
    key = sync['parse_env'](sync['ENV_PATH'])['JELLYFIN_API_KEY']
    base = 'http://127.0.0.1:8096'
    def api(path, method='GET', **params):
        req = urllib.request.Request(base + path + '?' + urllib.parse.urlencode(params), method=method,
            headers={'Authorization': 'MediaBrowser Client="VM100", Device="Collections", DeviceId="vm100-maintenance", Version="1", Token="' + key + '"'})
        with urllib.request.build_opener(sync['NoRedirect']()).open(req,timeout=45) as res:
            return json.loads(res.read() or b'{}')

    uid = next(x['Id'] for x in api('/Users') if x['Policy']['IsAdministrator'])
    def items(**params):
        page = api('/Items',userId=uid,limit=4000,**params)
        if page['TotalRecordCount'] != len(page['Items']):
            raise RuntimeError('Incomplete library page')
        return page['Items']

    shows = items(recursive='true',includeItemTypes='Series',fields='Genres,ProductionLocations')
    shows = [i for i in shows if (i.get('ProductionYear') or 0)>=2020 and not {'Talk','Soap','News'} & set(i.get('Genres',[]))]
    if len(shows)<20:
        raise RuntimeError('Library unavailable')
    shows.sort(key=lambda i:(i['Name']!='This City Is Ours',-i['ProductionYear'],-(i.get('CommunityRating') or 0),i['Name']))
    groups = {
        'British Crime & Drama': lambda i: 'United Kingdom' in i.get('ProductionLocations',[]) and genre(i,'Crime','Drama','Mystery','Thriller'),
        'New Series · 2026': lambda i:i['ProductionYear']==2026,
        'Series · 2025': lambda i:i['ProductionYear']==2025,
        'Series · 2024': lambda i:i['ProductionYear']==2024,
        'Crime & Detectives': lambda i:genre(i,'Crime'),
        'Mystery & Thrillers': lambda i:genre(i,'Mystery','Thriller','Suspense'),
        'Sci-Fi & Fantasy': lambda i:genre(i,'Sci-Fi & Fantasy','Science Fiction','Fantasy','Sci-Fi'),
        'Comedy Series': lambda i:genre(i,'Comedy'),
        'Drama Series': lambda i:genre(i,'Drama'),
        'Documentary Series': lambda i:genre(i,'Documentary'),
        'Animation Series': lambda i:genre(i,'Animation'),
    }
    def genre(i,*tags):
        return bool(set(i.get('Genres',[])).intersection(tags))

    boxes = {x['Name']:x['Id'] for x in items(recursive='true',includeItemTypes='BoxSet')}
    targets = {name:[i['Id'] for i in shows if match(i)][:36] for name,match in groups.items()}
    targets.update(archive(managed.get('Still Running',{}).get('ids',[])))
    for name,desired in targets.items():
        if len(desired)<2 and (name in groups or name not in managed):
            continue
        if name not in managed:
            if name in boxes:
                continue
            box = api('/Collections','POST',name=name,ids=','.join(desired))['Id']
            managed[name]={'id':box,'ids':desired}
        else:
            box=managed[name]['id']
            if boxes.get(name)!=box:
                continue
            current={i['Id'] for i in items(parentId=box)}
            add=set(desired)-current
            # Only detach links created by this job, preserving manual additions.
            remove=(set(managed[name]['ids']) & current)-set(desired)
            if add:
                api('/Collections/'+box+'/Items','POST',ids=','.join(sorted(add)))
            if remove:
                api('/Collections/'+box+'/Items','DELETE',ids=','.join(sorted(remove)))
            managed[name]['ids']=sorted((set(managed[name]['ids'])|add)-remove)
        tmp=registry.with_suffix('.tmp')
        tmp.write_text(json.dumps(managed))
        tmp.replace(registry)
        print(name,len(desired),flush=True)


if __name__ == '__main__':
    main()
