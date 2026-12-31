"""Read structured cards from the signed-in Firefox session inside VM100."""
import json
import re
import select
import socket
import sys
import time
from urllib.parse import urlencode


PAGES = {
    'home': '/',
    'subscriptions': '/feed/subscriptions',
    'history': '/feed/history',
    'watch-later': '/playlist?list=WL',
    'liked': '/playlist?list=LL',
    'search': '/results',
}

READ_PAGE = r"""
const cards = [];
const seen = new Set();
const avatar = document.querySelector('#avatar-btn, ytd-masthead #buttons yt-avatar-shape, ytd-masthead button[aria-label="Account menu"]');
const config = window.wrappedJSObject?.ytcfg?.get?.('LOGGED_IN');
for (const link of document.querySelectorAll('ytd-page-manager a[href*="/watch?"], ytd-page-manager a[href^="/shorts/"]')) {
  if (!link.getClientRects().length) continue;
  const url = new URL(link.href, location.href);
  if (url.origin !== 'https://www.youtube.com') continue;
  const id = url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.split('/')[2];
  if (!/^[\w-]{11}$/.test(id || '') || seen.has(id)) continue;
  const card = link.closest('ytd-video-renderer, ytd-grid-video-renderer, ytd-rich-item-renderer, yt-lockup-view-model, ytd-playlist-video-renderer, ytd-reel-item-renderer, ytd-compact-video-renderer');
  const label = card?.querySelector('a#video-title, a#video-title-link, .ytLockupMetadataViewModelTitle, .yt-lockup-metadata-view-model__title, a[title][href*="/watch?"]');
  const title = (label?.getAttribute('title') || label?.textContent || link.getAttribute('title') || link.textContent).trim();
  if (!title || title.length > 240) continue;
  const rows = [...(card?.querySelectorAll('.ytContentMetadataViewModelMetadataRow, .yt-content-metadata-view-model__metadata-row') || [])];
  const parts = rows.flatMap(row => {
    const text = [...row.querySelectorAll('.ytContentMetadataViewModelMetadataText')];
    return (text.length ? text : [row]).map(node => node.textContent.trim()).filter(Boolean);
  });
  const uploader = (card?.querySelector('ytd-channel-name a, #channel-name, #byline')?.textContent || parts[0] || '').trim();
  const stats = card?.querySelector('#metadata-line');
  const metadata = (stats ? [...stats.children].map(node => node.textContent.trim()).filter(Boolean).join(' · ') :
    parts.filter(part => part !== uploader).join(' · ')).slice(0, 120);
  const durationText = (card?.querySelector('ytd-thumbnail-overlay-time-status-renderer #text, yt-thumbnail-badge-view-model .ytBadgeShapeText, .yt-thumbnail-overlay-badge-view-model__badge .yt-badge-shape__text, thumbnail-overlay-badge-view-model .yt-badge-shape__text, yt-thumbnail-overlay-badge-view-model .yt-badge-shape__text')?.textContent || '').trim();
  const durationLabel = /^\d{1,3}:\d{2}(?::\d{2})?$/.test(durationText) ? durationText : '';
  seen.add(id);
  const live = Boolean(card?.querySelector('[overlay-style="LIVE"], .badge-style-type-live-now, yt-thumbnail-badge-view-model .ytBadgeShapeLive'));
  cards.push({id, title, uploader: uploader.slice(0, 100), metadata, durationLabel, live});
  if (cards.length >= 30) break;
}
return {
  signedIn: config === true || Boolean(avatar),
  signedOut: Boolean(document.querySelector('ytd-masthead a[href*="accounts.google.com"], ytd-masthead a[href*="ServiceLogin"]')),
  items: cards
};
"""

ACCOUNT = r"""
const name = document.querySelector('ytd-multi-page-menu-renderer #account-name');
return name?.textContent?.trim().slice(0, 120) || '';
"""

VIDEO_PRESENTATION = r"""
const url = new URL(location.href);
const native = url.hostname === '127.0.0.1' && /^\/[a-f0-9]{32}\/watch$/.test(url.pathname);
if ((!native && (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch')) ||
    url.searchParams.get('v') !== arguments[0]) return 'source-mismatch';
const player = document.querySelector('#movie_player');
const video = player?.querySelector('video');
if (!video) return 'no-video';
if (player.classList.contains('ad-showing')) return 'ad-playing';
if (video.ended) return 'video-ended';
if (video.paused) return 'video-paused';
if (video.readyState < 2) return 'video-buffering';
if (!document.hasFocus()) return 'page-unfocused';
// Only change tracks when the player explicitly identifies the original.
// Continue through the normal fullscreen stability check after the switch.
if (!arguments[1]) {
  try {
    const api = player.wrappedJSObject || player;
    const isOriginal = track => track?.isOriginal === true ||
      /\(original\)/i.test(track?.displayName || track?.getLanguageInfo?.()?.name || '');
    const tracks = api.getAvailableAudioTracks?.();
    const original = tracks && Array.prototype.find.call(tracks, isOriginal);
    const current = api.getAudioTrack?.();
    if (original && current !== original && !isOriginal(current) &&
        (original.id == null || original.id !== (current?.id ?? current)) &&
        typeof api.setAudioTrack === 'function') {
      api.setAudioTrack(original);
      return 'audio-switch-requested';
    }
  } catch {
    // Player APIs vary across YouTube builds. Capture can still proceed.
  }
}
const full = document.fullscreenElement;
if (full) {
  if (!full.contains(video)) return 'wrong-fullscreen-element';
  const box = player.getBoundingClientRect();
  const picture = video.getBoundingClientRect();
  const ready = innerWidth >= screen.width - 2 && innerHeight >= screen.height - 2 &&
    box.left <= 2 && box.top <= 2 && box.right >= innerWidth - 2 && box.bottom >= innerHeight - 2 &&
    picture.width > 0 && picture.height > 0;
  const chat = document.querySelector('#panels-full-bleed-container #chatframe');
  const container = player.closest('#player-full-bleed-container');
  const row = container?.parentElement;
  if (chat && row?.id === 'full-bleed-container' && row.contains(chat) &&
      chat.getBoundingClientRect().width > 0 && box.width < innerWidth - 2 &&
      !document.getElementById('openplay-video-only')) {
    // YouTube can keep chat replay beside the video even in fullscreen.
    // Scope the layout to this document's fullscreen chat, including SPA navigation.
    const style = document.createElement('style');
    style.id = 'openplay-video-only';
    style.textContent = `
      :fullscreen #full-bleed-container > #panels-full-bleed-container:has(#chatframe) {
        display: none !important;
      }
      :fullscreen #full-bleed-container:has(#chatframe) > #player-full-bleed-container {
        width: 100% !important; max-width: 100% !important; flex: 1 1 100% !important;
      }`;
    document.head.append(style);
    window.dispatchEvent(new Event('resize'));
    return 'fullscreen-geometry';
  }
  const adjusted = document.getElementById('openplay-video-only') && chat && row?.contains(chat);
  if (ready && (!adjusted || (chat.getBoundingClientRect().width === 0 &&
      Math.abs(picture.left + picture.width / 2 - innerWidth / 2) <= 3))) return 'fullscreen';
  // Revalidate the video, focus and layout in this same script before
  // leaving a stuck fullscreen transition. Never capture a windowed page.
  if (arguments[2]) document.exitFullscreen().catch(() => {});
  return 'fullscreen-geometry';
}
if (!document.fullscreenEnabled) return 'fullscreen-disabled';
return player.querySelector('button.ytp-fullscreen-button') ? 'can-enter' : 'no-fullscreen-button';
"""


UNLOAD_VIDEO = r"""
const url = new URL(location.href);
const native = url.hostname === '127.0.0.1' && /^\/[a-f0-9]{32}\/watch$/.test(url.pathname);
if ((!native && (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch')) ||
    url.searchParams.get('v') !== arguments[0]) return null;
const player = document.querySelector('#movie_player');
const video = player?.querySelector('video');
const seconds = video && !player.classList.contains('ad-showing') && !video.ended &&
  Number.isFinite(video.currentTime) ? Math.max(0, Math.floor(video.currentTime)) : 0;
video?.pause();
setTimeout(() => location.replace('about:blank'), 0);
return seconds;
"""


class Marionette:
    def __init__(self, connection):
        self.connection = connection
        self.reader = connection.makefile('rb')
        self.message_id = 0
        self.read()

    def read(self):
        prefix = bytearray()
        while len(prefix) < 12:
            digit = self.reader.read(1)
            if digit == b':':
                length = int(prefix)
                if length > 2 * 1024 * 1024:
                    raise RuntimeError('Unexpected browser response')
                return json.loads(self.reader.read(length))
            if not digit or not digit.isdigit():
                break
            prefix.extend(digit)
        raise RuntimeError('Invalid Firefox automation response')

    def call(self, command, **kwargs):
        self.message_id += 1
        message = json.dumps([0, self.message_id, command, kwargs]).encode('utf-8')
        self.connection.sendall(str(len(message)).encode('ascii') + b':' + message)
        kind, message_id, error, result = self.read()
        if kind != 1 or message_id != self.message_id or error:
            raise RuntimeError('Firefox could not ' + command)
        return result

    def script(self, code, *args):
        return self.call('WebDriver:ExecuteScript', script=code, args=list(args))['value']


# The card title can be translated, abbreviated or outdated. Verify the
# active watch page before letting the separate playback controls act on it.
SOURCE_READY = r"""
const url = new URL(location.href);
if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch' ||
    url.searchParams.get('v') !== arguments[0]) return 'source-mismatch';
const player = document.querySelector('#movie_player');
if (!player?.querySelector('video')) return 'no-video';
const id = (player.wrappedJSObject || player).getVideoData?.()?.video_id;
if (id && id !== arguments[0]) return 'source-mismatch';
if (arguments[1]) {
  const video = player.querySelector('video');
  if (!document.hasFocus() || video.ended || video.error) return 'inactive';
  if (video.paused) {
    if (arguments[2]) video.play().catch(() => {});
    return 'paused';
  }
  return video.readyState >= 2 ? video.currentTime : 'buffering';
}
return 'ready';
"""


def watch_progress(browser, video_id):
    # Confirm advancing media time, not merely a present video or a play request.
    browser.call('WebDriver:NewSession', capabilities={})
    try:
        first = None
        requested = False
        for attempt in range(7):
            state = browser.script(SOURCE_READY, video_id, True, not requested)
            if state in ('source-mismatch', 'inactive', 'no-video'):
                return state
            if type(state) in (int, float):
                if first is not None and state - first >= 0.05:
                    return 'playing'
                first = state if first is None else first
            else:
                requested |= state == 'paused'
                first = None
            if attempt < 6:
                time.sleep(.2)
        return 'paused' if state == 'paused' else 'buffering'
    finally:
        browser.call('WebDriver:DeleteSession')


def wait_for_watch_page(browser, video_id):
    browser.call('WebDriver:NewSession', capabilities={})
    try:
        deadline = time.monotonic() + 18
        state = 'navigating'
        while time.monotonic() < deadline:
            try:
                state = browser.script(SOURCE_READY, video_id)
            except RuntimeError:
                # Navigation can replace the document during ExecuteScript.
                state = 'navigating'
            if state == 'ready':
                break
            time.sleep(0.3)
        return state
    finally:
        browser.call('WebDriver:DeleteSession')


def ensure_fullscreen(browser, video_id):
    browser.call('WebDriver:NewSession', capabilities={})
    started = time.monotonic()
    state = 'not-checked'
    seen = []
    clicks = errors = 0
    try:
        browser.call('WebDriver:SetTimeouts', implicit=0, script=2000)
        deadline = started + 16
        next_click = started
        stable_since = None
        audio_switch_requested = False
        geometry_since = None
        geometry_reset = False
        while time.monotonic() < deadline:
            reset = (geometry_since is not None and not geometry_reset and clicks < 3
                     and time.monotonic() - geometry_since >= 2)
            args = (True,) if reset else ()
            state = browser.script(VIDEO_PRESENTATION, video_id, audio_switch_requested, *args)
            if state != 'fullscreen-geometry':
                geometry_since = None
            elif reset:
                geometry_reset = True
                next_click = time.monotonic() + 0.75
            elif geometry_since is None:
                geometry_since = time.monotonic()
            if state == 'audio-switch-requested':
                audio_switch_requested = True
            now = time.monotonic()
            if state == 'ad-playing':
                deadline = started + 33
            if state not in seen:
                seen.append(state)
            if state == 'fullscreen':
                if stable_since is None:
                    stable_since = now
                if now - stable_since >= 0.6:
                    break
            else:
                stable_since = None
            # A successful WebDriver click does not mean YouTube entered fullscreen.
            # Retry only after a fresh probe confirms the expected video is still windowed.
            if state == 'can-enter' and clicks < 3 and now >= next_click:
                clicks += 1
                try:
                    element = browser.call('WebDriver:FindElement', using='css selector',
                                           value='#movie_player button.ytp-fullscreen-button')
                    browser.call('WebDriver:ElementClick', id=element['value']['element-6066-11e4-a52e-4f735466cecf'])
                except (KeyError, RuntimeError):
                    errors += 1
                next_click = time.monotonic() + 1.5
            time.sleep(0.25)
        else:
            if state == 'fullscreen':
                state = 'fullscreen-unstable'
        return {'state': state, 'seen': seen, 'clicks': clicks, 'errors': errors,
                'ms': round((time.monotonic() - started) * 1000)}
    finally:
        browser.call('WebDriver:DeleteSession')


def unload_video(browser, video_id):
    browser.call('WebDriver:NewSession', capabilities={})
    try:
        browser.call('WebDriver:SetTimeouts', script=2000)
        seconds = browser.script(UNLOAD_VIDEO, video_id)
        if seconds is None:
            return None
        for _ in range(15):
            if browser.call('WebDriver:GetCurrentURL')['value'] == 'about:blank':
                return seconds
            time.sleep(0.2)
        raise RuntimeError('Firefox did not unload the idle video')
    finally:
        browser.call('WebDriver:DeleteSession')


def read_page(browser, page, query, interruptible=False):
    def check_cancel():
        if interruptible and select.select([sys.stdin], [], [], 0)[0]:
            raise InterruptedError('Firefox library read was interrupted for playback')

    url = 'https://www.youtube.com' + PAGES[page]
    if page == 'search':
        url += '?' + urlencode({'search_query': query})
    browser.call('WebDriver:NewSession', capabilities={'alwaysMatch': {'pageLoadStrategy': 'eager'}})
    scratch = None
    try:
        check_cancel()
        initial = browser.call('WebDriver:GetWindowHandle')['value']
        scratch = browser.call('WebDriver:NewWindow', type='tab')['handle']
        browser.call('WebDriver:SwitchToWindow', handle=scratch)
        browser.call('WebDriver:SetTimeouts', pageLoad=8000, script=3000)
        browser.call('WebDriver:Navigate', url=url)
        deadline = time.monotonic() + 5
        while True:
            check_cancel()
            result = browser.script(READ_PAGE)
            if result['signedOut'] or (result['signedIn'] and result['items']) or time.monotonic() >= deadline:
                break
            time.sleep(0.4)
        if not result['signedIn']:
            return {'signedIn': False, 'items': []}
        if page == 'home':
            check_cancel()
            browser.script('document.querySelector("#avatar-btn, ytd-masthead #buttons yt-avatar-shape, ytd-masthead button[aria-label=\'Account menu\']")?.click(); return null;')
            for _ in range(8):
                check_cancel()
                name = browser.script(ACCOUNT)
                if name:
                    result['account'] = name
                    break
                time.sleep(0.2)
        return {key: value for key, value in result.items() if key != 'signedOut'}
    finally:
        if scratch:
            try:
                browser.call('WebDriver:SwitchToWindow', handle=scratch)
                browser.call('WebDriver:CloseWindow')
                browser.call('WebDriver:SwitchToWindow', handle=initial)
            except (RuntimeError, OSError):
                pass
        try:
            browser.call('WebDriver:DeleteSession')
        except (RuntimeError, OSError):
            pass


# Only repair an explicit player error on the same fullscreen capture.
# Never restart a paused, ended, background or unrelated video.
CHECK_CAPTURE = r"""
const [id, position, retry] = arguments;
const url = new URL(location.href);
const p = document.querySelector('#movie_player');
const v = p?.querySelector('video');
if (url.hostname==='127.0.0.1' && /^\/[a-f0-9]{32}\/watch$/.test(url.pathname) &&
    url.searchParams.get('v')===id && v && document.fullscreenElement?.contains(v)) {
  const n=(window.wrappedJSObject||window).nativePlayer;
  if (v.ended && !v.error && !n?.audio.error) return 'ended';
  return v.error || n?.audio.error ? 'native-error' : Math.floor(v.currentTime);
}
if (url.origin !== 'https://www.youtube.com' || url.pathname !== '/watch' ||
    url.searchParams.get('v') !== id || !document.hasFocus() || !v ||
    !document.fullscreenElement?.contains(v) || p.classList.contains('ad-showing')) return null;
const api = p.wrappedJSObject || p;
if (api.getVideoData?.()?.video_id !== id) return null;
if (v.ended && !v.error) return 'ended';
if (!v.paused && v.readyState >= 2) return Math.floor(v.currentTime);
const error = p.querySelector('.ytp-error-content-wrap');
if (!v.ended && v.readyState === 0 && api.getPlayerState?.() === -1 &&
    error?.getClientRects().length && error.textContent.trim() && typeof api.loadVideoById === 'function') {
  if (!retry) return 'watch-error';
  api.loadVideoById(id, position);
  return 'retried';
}
return null;
"""


def check_capture(browser, video_id, position, retry):
    browser.call('WebDriver:NewSession', capabilities={})
    try:
        return browser.script(CHECK_CAPTURE, video_id, position, retry)
    finally:
        browser.call('WebDriver:DeleteSession')


def main():
    if len(sys.argv) == 4 and sys.argv[1] == 'native-control':
        with socket.create_connection(('127.0.0.1', 2828), timeout=5) as connection:
            browser = Marionette(connection)
            browser.call('WebDriver:NewSession', capabilities={})
            try:
                result = browser.script("""
const n=(window.wrappedJSObject||window).nativePlayer;
if(location.href!==arguments[0] || !n) return false;
if(arguments[1]==='pause') n.pause();
else if(arguments[1]==='position'){
  const v=document.querySelector('video');
  if (!v || v.readyState<2 || n.audio.readyState<2 || v.paused || n.audio.paused) return false;
  return Math.min(n.audio.currentTime, v.currentTime);
}
return true;""", sys.argv[2], sys.argv[3])
                print(json.dumps(result))
            finally:
                browser.call('WebDriver:DeleteSession')
        return
    if len(sys.argv) == 5 and sys.argv[1] == 'check-capture':
        _, _, video_id, position, retry = sys.argv
        if not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id) or not position.isdecimal() or retry not in ('0', '1'):
            raise ValueError('Invalid capture check')
        with socket.create_connection(('127.0.0.1', 2828), timeout=3) as connection:
            print(json.dumps(check_capture(Marionette(connection), video_id, int(position), retry == '1')))
        return
    if len(sys.argv) == 3 and sys.argv[1] in ('capture-fullscreen', 'unload-video', 'source-ready', 'watch-progress'):
        action, video_id = sys.argv[1:]
        if not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
            raise ValueError('Invalid YouTube video ID')
        with socket.create_connection(('127.0.0.1', 2828), timeout=5) as connection:
            browser = Marionette(connection)
            handlers = {'capture-fullscreen': ensure_fullscreen, 'unload-video': unload_video,
                        'source-ready': wait_for_watch_page, 'watch-progress': watch_progress}
            result = handlers[action](browser, video_id)
            print(json.dumps(result, separators=(',', ':')))
        return
    args = sys.argv[1:]
    interruptible = args[:1] == ['--interruptible']
    if interruptible:
        args = args[1:]
    if len(args) not in (1, 2) or args[0] not in PAGES:
        raise ValueError('Invalid YouTube page')
    page = args[0]
    query = args[1] if len(args) == 2 else ''
    if len(query) > 180 or (page == 'search') != bool(query):
        raise ValueError('Invalid YouTube search')
    with socket.create_connection(('127.0.0.1', 2828), timeout=11) as connection:
        print(json.dumps(read_page(Marionette(connection), page, query, interruptible), ensure_ascii=True))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, RuntimeError, OSError, KeyError, TypeError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
