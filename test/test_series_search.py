import unittest
from unittest.mock import patch

from tools import modern_series_catalog as catalog


class SeriesSearch(unittest.TestCase):
    def test_cold_catalogue_timeout_does_not_slow_interactive_requests(self):
        import io
        from unittest.mock import Mock
        for path, timeout in [('/catalog/movie/popular.json', 26), ('/stream/movie/tt1.json', 12),
                              ('/meta/movie/tt1.json', 12), ('/manifest.json', 12)]:
            handler = Mock(path=path, wfile=io.BytesIO())
            with patch.object(catalog, 'fetch', return_value={'catalogs': []}) as fetch:
                catalog.Handler.do_GET(handler)
            handler.send_response.assert_called_once_with(200)
            self.assertEqual(fetch.call_args.kwargs.get('timeout', 12), timeout)

    city = ('tmdb:255570', 'This City Is Ours', None, 2025, 'Drama|Crime', 'United Kingdom', 'BBC One')

    def test_missing_words_alias_and_facets(self):
        for term in ('this city ours', 'this city is our', 'BBC detective', 'British Crime',
                     'Этот город принадлежит нам', 'Це наше місто', '2025 drama',
                     'Британский детектив', 'Британський детектив'):
            self.assertGreater(catalog.rank(catalog.words(term), self.city), 0, term)
        self.assertEqual(catalog.rank('2024 drama', self.city), 0)
        self.assertEqual(catalog.rank('2025 thriller', self.city), 0)

    def test_order_and_typo(self):
        show = ('tmdb:95396','Severance',None,2022,'Mystery','United States','Apple TV')
        self.assertGreater(catalog.rank('severence',show),0)
        self.assertGreater(catalog.rank('severance',show),catalog.rank('severence',show))
        self.assertGreater(catalog.rank('2022 thriller',show),0)
        self.assertEqual(catalog.rank('se',show),0)

    def test_local_and_remote_share_one_id(self):
        result = {'id':self.city[0], 'name':self.city[1]}
        with patch.object(catalog,'local_titles',return_value=[self.city]), \
             patch.object(catalog,'detail',return_value=result), \
             patch.object(catalog,'lookup',return_value=[{'id':'tt31438328'}]) as lookup:
            self.assertEqual(catalog.search('This City Is Ours'),[result])
            lookup.assert_not_called()
            self.assertEqual(catalog.search('this city ours'),[result])
            lookup.side_effect = TimeoutError()
            self.assertEqual(catalog.search('this city ours'),[result])

    def test_original_premiere(self):
        self.assertFalse(catalog.modern({'releaseInfo':'1985-','year':2026}))
        self.assertTrue(catalog.modern({'releaseInfo':'2020-'}))

    def test_legacy_search_is_separate_from_discovery(self):
        soap = dict(id='tmdb:1871', name='EastEnders', type='series', releaseInfo='1985-', genres=['Soap'])
        with patch.object(catalog, 'fetch', return_value={'meta':soap}), \
             patch.object(catalog, 'local_titles', return_value=[]), \
             patch.object(catalog, 'lookup', return_value=[{'id':'tt12345'}]) as lookup:
            self.assertIsNone(catalog.detail('tt12345'))
            self.assertEqual(catalog.search('EastEnders'), [soap])
            lookup.assert_called_once_with('EastEnders', timeout=2.5, discovery=False)

    def test_older_collection_membership(self):
        from tools.series_collections import archive_group
        def group(name='The Rookie', genres='Crime', status='Continuing', date='2026-01-01'):
            return archive_group(name, genres, status, date, '2025-06-22')
        self.assertEqual(group(), 'Still Running')
        self.assertEqual(group(status='Ended'), 'Classics')
        self.assertIsNone(group(date='2025-06-21'))
        self.assertIsNone(group(genres='Drama|Soap'))
        self.assertIsNone(group(name='EastEnders'))
        self.assertIsNone(group(status='Unknown'))
