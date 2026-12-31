// Track indices belong to a file. Keep the language separately so a
// replacement edition cannot silently reinterpret the old numeric index.
export function selectionQuery(choices, preferred, { source, conversion, bandwidthSaver, lighter }) {
  const query = new URLSearchParams({ source });
  const language = (lighter && choices.selectedLanguage) || choices.language || preferred;
  if (language) query.set('language', language);
  if (choices.version) query.set('version', choices.version);
  if (choices.exclude) query.set('exclude', choices.exclude);
  if (lighter) query.set('lighter', '1');
  else if (choices.audioIndex != null && (choices.version || choices.manualAudio || !language)) {
    query.set('audio', choices.audioIndex);
  }
  if (conversion) query.set('conversion', conversion);
  if (bandwidthSaver) query.set('quality', '480');
  return query;
}

export function selectedVersion(media, choices, preferred) {
  const changed = choices.version && media.version !== choices.version;
  const selectedLanguage = media.audioTracks?.find(t => t.index === media.audioIndex)?.language;
  return {
    version: media.version, nextVersion: media.nextVersion, source: media.sourceIndex,
    alternateSource: media.nextSource ?? null, audioIndex: media.audioIndex, selectedLanguage,
    language: choices.manualAudio ? choices.language : preferred || selectedLanguage,
    manualAudio: choices.manualAudio, delay: choices.delay,
    subtitleIndex: changed && choices.subtitleIndex !== -1 ? undefined : choices.subtitleIndex,
  };
}

export function alternateVersion(choices) {
  return {
    language: choices.language, manualAudio: choices.manualAudio, version: choices.nextVersion,
    exclude: choices.version, subtitleIndex: choices.subtitleIndex === -1 ? -1 : undefined, delay: choices.delay,
  };
}
