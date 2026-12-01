/** Validate APIs required by the current canvas and Web Audio player. */
export function requireBrowserPlayback(scope) {
  if (!scope.isSecureContext) throw new Error('Canvas playback needs a secure HTTPS connection.');
  if (!scope.VideoDecoder || !scope.AudioDecoder || !scope.AudioContext) {
    throw new Error('This browser cannot run the OpenPlay canvas player: WebCodecs and Web Audio are required.');
  }
}
