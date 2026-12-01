"""Generate optional, synthetic HLS fixtures for the production player."""
import argparse
from pathlib import Path
import subprocess
import tempfile


def build(destination, ffmpeg):
    if not (destination.parent / 'index.html').is_file():
        raise SystemExit('Run npm run build before generating playback-check media.')
    destination.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination) as work:
        temporary = Path(work)
        for width, height, ceiling in ((1280, 720, '2800k'), (854, 480, '1500k')):
            name = f'openplay-check-{height}'
            subprocess.run([
                ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error',
                '-f', 'lavfi', '-i', f'testsrc2=size={width}x{height}:rate=30',
                '-f', 'lavfi', '-i', 'aevalsrc=0.12*sin(2*PI*800*t)*between(mod(t\\,5)\\,1\\,1.2):s=48000',
                '-t', '60', '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(mod(t,5),1,1.16666)'",
                '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '2', '-pix_fmt', 'yuv420p',
                '-crf', '22', '-maxrate', ceiling, '-bufsize', ceiling,
                '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-c:a', 'aac', '-b:a', '96k',
                '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
                '-hls_flags', 'independent_segments', '-hls_fmp4_init_filename', f'{name}-init.mp4',
                '-hls_segment_filename', f'{name}-%03d.m4s', f'{name}.m3u8',
            ], cwd=temporary, check=True)
        for file in sorted(temporary.iterdir(), key=lambda path: path.suffix == '.m3u8'):
            file.replace(destination / file.name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ffmpeg', default='ffmpeg')
    args = parser.parse_args()
    build(Path(__file__).resolve().parents[1] / 'dist' / 'assets', args.ffmpeg)
