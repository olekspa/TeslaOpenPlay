/** Keep tracks from one container on their common presentation timeline. */
export function audioTimelineOrigin(videoOrigin, audioOrigin, separateAudio) {
  return separateAudio ? audioOrigin : videoOrigin;
}
