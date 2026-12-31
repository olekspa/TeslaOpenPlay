import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools import modern_series_catalog as catalog


class RussianAudio(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = Path(tmp.name) / 'library.db'
        setting = patch.object(catalog, 'DATABASE', path)
        setting.start()
        self.addCleanup(setting.stop)
        self.db = sqlite3.connect(path)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE Users (AudioLanguagePreference TEXT, PlayDefaultAudioTrack INTEGER);
            INSERT INTO Users VALUES ('rus', 0);
            CREATE TABLE BaseItems (Id INTEGER, Path TEXT, PrimaryVersionId INTEGER, ExternalId TEXT);
            CREATE TABLE MediaStreamInfos (ItemId INTEGER, StreamType INTEGER,
                                           Language TEXT, IsExternal INTEGER);
            INSERT INTO BaseItems (Id, Path, PrimaryVersionId) VALUES (1, 'https://example.org/hdr', 10),
                                         (2, 'https://example.org/dual', 10),
                                         (3, 'https://example.org/other', 10);
            INSERT INTO MediaStreamInfos VALUES (1, 0, 'eng', 0), (1, 2, 'rus', 0),
                                                (1, 0, 'rus', 1), (2, 0, 'eng', 0),
                                                (2, 0, 'rus', 0), (3, 0, 'rus', 0);
        """)
        self.hdr = dict(name='4K 🎫', description='HDR\n📦 6 GB\n🌎 Russian • English • Spanish',
                        url='https://example.org/hdr')
        self.dual = dict(name='4K 🎫', description='📦 10 GB\n🌎 Russian • English',
                         url='https://example.org/dual')
        self.other = dict(name='1080p 🎫', url='https://example.org/other')

    def test_verified_audio_beats_subtitles_and_label(self):
        unknown = dict(self.hdr, url='https://example.org/unknown')
        notice = dict(name='Source unavailable')
        original = [self.hdr, unknown, self.dual, self.other, notice]
        expected = [self.dual, self.other, unknown, self.hdr, notice]
        actual = catalog.prefer_russian_audio(original)
        self.assertEqual([s.get('url') for s in actual], [s.get('url') for s in expected])
        self.assertIn('Audio: Russian', actual[0]['description'])
        self.assertIn('English', actual[0]['description'])
        self.assertIn('Audio: Unverified', actual[2]['description'])
        self.assertIn('Audio: English', actual[3]['description'])
        self.assertNotIn('Russian', actual[3]['description'])
        self.assertIn('HDR\n📦 6 GB', actual[3]['description'])
        self.assertIs(actual[4], notice)
        self.assertEqual(catalog.prefer_russian_audio(actual), actual)
        self.assertIn('🌎', original[0]['description'])

    def test_no_promotion_across_availability_groups_or_unverified_urls(self):
        for other in [dict(self.dual, name='4K 🎟️'), dict(self.dual, name='unknown'),
                      dict(self.dual, url=self.dual['url'] + '?different=1'),
                      dict(self.dual, url=None)]:
            streams = [self.hdr, other]
            actual = catalog.prefer_russian_audio(streams)
            self.assertEqual([s['url'] for s in actual], [s['url'] for s in streams])
            if other['url'] != self.dual['url']:
                self.assertNotIn('Audio: Russian', actual[1]['description'])

    def test_all_groups_and_lists_longer_than_one_hundred(self):
        notice = dict(name='Unavailable')
        unknown = [dict(self.hdr, url=f'https://example.org/{i}') for i in range(815)]
        streams = [*unknown, notice, self.dual, dict(self.hdr, name='4K 🎟️'),
                   dict(self.other, name='1080p 🎟️')]
        actual = catalog.prefer_russian_audio(streams)
        self.assertEqual(actual[0]['url'], self.dual['url'])
        self.assertIs(actual[len(unknown)], notice)
        self.assertEqual(actual[-2]['url'], self.other['url'])
        self.assertEqual(actual[-1]['url'], self.hdr['url'])
        self.assertCountEqual([s.get('url') for s in streams], [s.get('url') for s in actual])

    def test_episode_evidence_requires_same_series_season_group_and_release(self):
        self.db.execute("INSERT INTO BaseItems VALUES (10, 'gelato://stub/tt123:1:1', NULL, NULL)")
        hints = dict(filename='Show.S01E01.2160p.mkv', bingeGroup='release')
        self.db.execute("UPDATE BaseItems SET ExternalId=? WHERE Id=2", (json.dumps(hints),))
        self.db.commit()
        hints = dict(hints, filename='Show.S01E02.2160p.mkv')
        candidate = dict(self.hdr, url='https://example.org/next', behaviorHints=hints)
        unverified = dict(self.hdr, url='https://example.org/untested')
        path = '/stream/series/tt123:1:2.json'
        def sort(p=path, **changes):
            return catalog.prefer_russian_audio(
                [unverified, dict(candidate, behaviorHints=dict(hints, **changes)), self.dual], p)
        ranked = sort()
        self.assertEqual(ranked[0]['url'], self.dual['url'])
        self.assertEqual(ranked[1]['url'], candidate['url'])
        self.assertIn('Russian likely', ranked[1]['description'])
        for result in [sort(bingeGroup='elsewhere'), sort(filename='Other.S01E02.mkv'),
                       sort('/stream/series/tt999:1:2.json'), sort('/stream/series/tt123:2:2.json'),
                       sort('/stream/movie/tt123.json')]:
            self.assertEqual(result[1]['url'], unverified['url'])
            self.assertIn('Unverified', result[2]['description'])
        self.db.execute("INSERT INTO BaseItems VALUES (4, ?, 11, NULL)", (candidate['url'],))
        self.db.execute("INSERT INTO MediaStreamInfos VALUES (4, 0, 'eng', 0)")
        self.db.commit()
        self.assertIn('Audio: English', sort()[-1]['description'])

    def test_conflicting_releases_and_missing_languages_are_not_verified(self):
        for n, version in enumerate((2, 1), 1):
            self.db.execute("INSERT INTO BaseItems VALUES (?, ?, NULL, NULL)",
                            (10+n, f'gelato://stub/tt123:1:{n}'))
            info = dict(filename=f'Test.S01E0{n}.mkv', bingeGroup='pack')
            self.db.execute("UPDATE BaseItems SET PrimaryVersionId=?, ExternalId=? WHERE Id=?",
                            (10+n, json.dumps(info), version))
        self.db.execute("UPDATE MediaStreamInfos SET Language='und' WHERE ItemId=3")
        self.db.commit()
        candidate = dict(self.hdr, url='https://example.org/new',
                         behaviorHints=dict(filename='Test.S01E03.mkv', bingeGroup='pack'))
        data = [self.other, candidate]
        result = catalog.prefer_russian_audio(data, '/stream/series/tt123%3A1%3A3.json')
        self.assertTrue(all('Audio: Unverified' in s['description'] for s in result))
        self.assertEqual([s['url'] for s in result], [s['url'] for s in data])

    def test_only_descriptions_are_changed_and_duplicates_survive(self):
        details = dict(behaviorHints={'filename': 'Test.Rus.Subs.mkv', 'videoSize': 777},
                       subtitles=[{'lang': 'rus'}], custom=['x', 'y'])
        listing = [dict(self.hdr, **details), self.dual, dict(self.hdr, **details)]
        ranked = catalog.prefer_russian_audio(listing)
        self.assertEqual(len(ranked), 3)
        for stream in ranked[1:]:
            self.assertIn('Audio: English', stream['description'])
            for key, value in details.items():
                self.assertEqual(stream[key], value)
        self.assertEqual(catalog.prefer_russian_audio([None, {}, 1]), [None, {}, 1])

    def test_subtitles_cannot_change_order_or_audio_labels(self):
        self.db.execute("UPDATE MediaStreamInfos SET Language='Ru-RU' WHERE ItemId=3")
        self.db.commit()
        versions = [self.hdr, self.other, self.dual]
        before = catalog.prefer_russian_audio(versions)
        self.db.execute("DELETE FROM MediaStreamInfos WHERE StreamType=2")
        self.db.execute("INSERT INTO MediaStreamInfos VALUES (3, 2, 'eng', 0)")
        self.db.commit()
        after = catalog.prefer_russian_audio([dict(s, description=s.get('description', '').replace(
            '🌎 Russian • English • Spanish', '🌎 Italian • German')) for s in versions])
        self.assertEqual(before, after)
        self.assertEqual(before[0]['url'], self.other['url'])

    def test_shared_or_changed_preferences_leave_order_alone(self):
        streams = [self.hdr, self.dual]
        for sql in ["UPDATE Users SET PlayDefaultAudioTrack=1",
                    "UPDATE Users SET AudioLanguagePreference='eng', PlayDefaultAudioTrack=0",
                    "INSERT INTO Users VALUES ('rus', 0)", "DROP TABLE Users"]:
            self.db.execute(sql)
            self.db.commit()
            self.assertEqual(catalog.prefer_russian_audio(streams), streams)

    def test_unavailable_database_preserves_fallbacks(self):
        streams = [self.hdr, self.dual]
        with patch.object(catalog.sqlite3, 'connect', side_effect=sqlite3.OperationalError()):
            self.assertEqual(catalog.prefer_russian_audio(streams), streams)
