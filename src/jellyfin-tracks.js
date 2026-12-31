import { parseCaptions, captionAt } from './player/captions.js';

const languages = {
  eng: 'English', ukr: 'Ukrainian', rus: 'Russian', spa: 'Spanish', fra: 'French', deu: 'German',
  ita: 'Italian', pol: 'Polish', jpn: 'Japanese', kor: 'Korean', por: 'Portuguese', zho: 'Chinese',
  ara: 'Arabic', hin: 'Hindi', nld: 'Dutch', swe: 'Swedish', tur: 'Turkish', ces: 'Czech',
};

function trackLabel(track) {
  const language = languages[track.language] ?? (track.language === 'und' ? 'Unknown language' : track.language);
  return [language, track.forced && 'Forced', track.channels && track.channels + ' ch',
    track.codec?.toUpperCase(), '#' + track.index].filter(Boolean).join(' · ');
}

export function createTrackControls({ post, persistSelect, position, changeAudio }) {
  const $ = selector => document.querySelector(selector);
  const preferredAudio = $('#jf-audio-language'), preferredSub = $('#jf-sub-language');
  const audio = $('#audio-track'), subtitles = $('#sub-track'), note = $('#track-note');
  const layer = $('#caption-layer'), panel = $('#track-panel');
  for (const select of [preferredAudio, preferredSub]) {
    select.add(new Option(select === preferredAudio ? 'Jellyfin default' : 'Off', ''));
    for (const [code, language] of Object.entries(languages)) select.add(new Option(language, code));
    // An explicit saved preference (including Jellyfin default) still wins.
    if (select === preferredAudio) select.value = 'rus';
    persistSelect(select);
  }
  for (const property of ['caption-size', 'caption-color', 'caption-bg']) {
    const select = $('#' + property);
    persistSelect(select);
    const backgrounds = { shade: '#000b', black: '#000', clear: 'transparent' };
    const apply = () => layer.style.setProperty('--' + property, backgrounds[select.value] ?? select.value);
    select.onchange = apply;
    apply();
  }
  let media, cues = [], delay = 0, pending, last = '', selection;
  function render(time) {
    const text = cues.length && !document.hidden ? captionAt(cues, time - delay / 10) : '';
    if (text === last) return;
    last = layer.textContent = text;
    layer.hidden = !text;
  }
  function setDelay(value) {
    delay = Math.max(-100, Math.min(100, value));
    if (selection) selection.delay = delay;
    $('#caption-delay').value = (delay / 10).toFixed(1) + ' s';
    render(position());
  }
  $('#earlier').onclick = () => setDelay(delay - 1);
  $('#later').onclick = () => setDelay(delay + 1);
  $('#reset-delay').onclick = () => setDelay(0);
  $('#tracks').onclick = () => panel.showModal();
  const toolbar = $('.player-toolbar');
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => layer.style.setProperty('--toolbar-height', toolbar.offsetHeight + 'px')).observe(toolbar);
  }
  function clear() {
    pending?.abort();
    pending = media = selection = undefined;
    cues = [];
    render(0);
    panel.close();
    $('#tracks').hidden = true;
  }
  async function load() {
    pending?.abort();
    cues = [];
    render(0);
    selection.subtitleIndex = subtitles.value === '' ? -1 : Number(subtitles.value);
    const bitmap = media.bitmapCount ? 'Image subtitles require server burn-in and are unavailable.' : '';
    note.textContent = bitmap;
    if (selection.subtitleIndex < 0) return;
    if (!media.grant) {
      note.textContent = 'Subtitles will load when you resume.';
      return;
    }
    note.textContent = 'Loading subtitles…';
    const controller = pending = new AbortController();
    try {
      const { vtt } = await post('subtitles', { grant: media.grant, index: selection.subtitleIndex },
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) });
      if (controller.signal.aborted) return;
      cues = parseCaptions(vtt);
      note.textContent = cues.length ? bitmap : 'No timed text in this track.';
      render(position());
    } catch {
      if (controller.signal.aborted) return;
      note.textContent = 'Could not load subtitles. Choose the track again to retry.';
      subtitles.value = '';
    }
  }
  subtitles.onchange = load;
  audio.onchange = () => {
    selection.audioIndex = Number(audio.value);
    selection.language = media.audioTracks.find(t => t.index === selection.audioIndex)?.language;
    selection.manualAudio = true;
    panel.close();
    changeAudio(selection);
  };
  return {
    clear, render,
    get language() { return preferredAudio.value; },
    release() {
      pending?.abort();
      if (media) media.grant = undefined;
    },
    attach(data, choices) {
      clear();
      media = { ...data };
      selection = choices;
      const { audioTracks = [], subtitleTracks = [] } = data;
      $('#tracks').hidden = !audioTracks.length && !subtitleTracks.length && !data.bitmapCount;
      audio.replaceChildren(...audioTracks.map(t => new Option(trackLabel(t), t.index)));
      if (!audioTracks.length) audio.add(new Option('Default audio', ''));
      audio.disabled = audioTracks.length < 2;
      if (data.audioIndex != null) audio.value = String(data.audioIndex);
      subtitles.replaceChildren(new Option('Off', ''), ...subtitleTracks.map(t => new Option(trackLabel(t), t.index)));
      subtitles.disabled = !subtitleTracks.length;
      const index = choices.subtitleIndex ?? subtitleTracks.find(t => t.language === preferredSub.value)?.index;
      if (subtitleTracks.some(t => t.index === index)) subtitles.value = String(index);
      setDelay(choices.delay ?? 0);
      void load();
    },
  };
}
