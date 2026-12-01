/** Build an explicit, opt-in extractor command. Browser credentials stay inside
 * the isolated VM container and are never passed in arguments or written here. */
export function extractorCommand(target, { flat = false, container = '', profile = false, python } = {}) {
  const args = ['-m','yt_dlp','--ignore-config','--no-cache-dir','--no-warnings','--no-playlist','--js-runtimes','node','--dump-single-json'];
  if (flat) args.push('--flat-playlist');
  if (container && profile) throw new Error('Choose one browser extractor mode.');
  if (profile) args.push('--cookies-from-browser', 'firefox:/config/profile');
  if (container) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(container)) throw new Error('Invalid browser container name.');
    args.push('--cookies-from-browser', 'firefox:/config/profile');
    args.push('--',target);
    // The container process can outlive a disconnected Docker CLI. Bound it inside the container as well.
    const lock = flat ? '/tmp/openplay-youtube-search.lock' : '/tmp/openplay-youtube-playback.lock';
    return { command: 'docker', args: ['exec','--user','1000:1000',container,
      'flock','-n','-E','75',lock,'timeout','--kill-after=1s',flat ? '20s' : '16s',
      '/tmp/openplay-venv/bin/python',...args] };
  }
  args.push('--', target);
  return { command: python, args };
}
