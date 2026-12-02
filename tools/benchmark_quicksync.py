"""Measure one Intel Quick Sync transcode at a time using Jellyfin FFmpeg."""

import argparse
import json
from pathlib import Path
import resource
import subprocess
import tempfile
import time


RENDITIONS = ((854, 480, "2100k"), (1280, 720, "4000k"))


def run(arguments, timeout=60):
    result = subprocess.run(arguments, text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "FFmpeg command failed.")
    return result.stdout


def child_cpu():
    usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    return usage.ru_utime + usage.ru_stime


def probe_video(ffprobe, file, fields):
    result = json.loads(run([
        ffprobe, "-v", "error", "-select_streams", "v:0",
        "-show_entries", f"stream={fields}", "-of", "json", str(file),
    ]))
    if not result.get("streams"):
        raise RuntimeError("No video stream was found.")
    return result["streams"][0]


def measure(ffmpeg, ffprobe, source, output, seconds, width, height, bitrate, device, hardware):
    if hardware:
        input_options = [
            "-init_hw_device", f"vaapi=va:{device}", "-init_hw_device", "qsv=qs@va",
            "-hwaccel", "vaapi", "-hwaccel_device", "va", "-hwaccel_output_format", "vaapi",
        ]
        video_filter = f"scale_vaapi=w={width}:h={height}:format=nv12,hwmap=derive_device=qsv,format=qsv"
        encoder = "h264_qsv"
    else:
        input_options = ["-threads", "2"]
        video_filter = f"scale={width}:{height},format=yuv420p"
        encoder = "libx264"
    args = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-nostats", "-progress", "pipe:1",
        "-filter_threads", "1", *input_options, "-i", str(source), "-t", str(seconds),
        "-map", "0:v:0", "-map", "0:a:0?", "-vf", video_filter,
        "-c:v", encoder, "-preset", "veryfast", "-threads", "2",
        "-b:v", bitrate, "-maxrate", bitrate, "-bufsize", bitrate,
        "-c:a", "aac", "-b:a", "128k", str(output),
    ]
    cpu_start = child_cpu()
    started = time.monotonic()
    progress = run(args)
    wall_seconds = time.monotonic() - started
    cpu_seconds = child_cpu() - cpu_start
    metrics = dict(line.split("=", 1) for line in progress.splitlines() if "=" in line)
    if metrics.get("progress") != "end" or int(metrics.get("frame", "0")) < 1:
        raise RuntimeError(f"{encoder} did not finish the {height}p output.")
    stream = probe_video(ffprobe, output, "codec_name,width,height,duration,r_frame_rate")
    if (stream["codec_name"], stream["width"], stream["height"]) != ("h264", width, height):
        raise RuntimeError(f"Unexpected encoding in {height}p output.")
    media_seconds = float(stream["duration"])
    return {
        "pipeline": "VA-API decode + scale, QSV encode" if hardware else "software decode + scale and encode",
        "encoder": encoder,
        "width": width,
        "height": height,
        "frame_rate": stream["r_frame_rate"],
        "frames": int(metrics["frame"]),
        "wall_seconds": round(wall_seconds, 3),
        "cpu_seconds": round(cpu_seconds, 3),
        "realtime_factor": round(media_seconds / wall_seconds, 2),
    }


def benchmark(ffmpeg, ffprobe, device, seconds, source=None, compare_software=False):
    with tempfile.TemporaryDirectory(prefix="openplay-quicksync-") as temporary:
        directory = Path(temporary)
        if source is None:
            source = directory / "source.mp4"
            run([
                ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30",
                "-f", "lavfi", "-i", "sine=frequency=800:sample_rate=48000",
                "-t", str(seconds), "-c:v", "libx264", "-threads", "2",
                "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", str(source),
            ])
        source_info = probe_video(ffprobe, source, "codec_name,pix_fmt,width,height,r_frame_rate")
        results = []
        for width, height, bitrate in RENDITIONS:
            for hardware in ((True, False) if compare_software else (True,)):
                output = directory / "output.mp4"
                results.append(measure(ffmpeg, ffprobe, source, output, seconds, width, height, bitrate, device, hardware))
                output.unlink()
        return {"source": source_info, "results": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ffmpeg", default="/usr/lib/jellyfin-ffmpeg/ffmpeg")
    parser.add_argument("--ffprobe", default="/usr/lib/jellyfin-ffmpeg/ffprobe")
    parser.add_argument("--device", default="/dev/dri/renderD128")
    parser.add_argument("--seconds", type=int, default=12, choices=range(4, 31), metavar="4..30")
    parser.add_argument("--input", type=Path, help="optional local video in place of the synthetic 1080p30 sample")
    parser.add_argument("--compare-software", action="store_true", help="also measure two-thread software transcoding")
    options = parser.parse_args()
    try:
        print(json.dumps(benchmark(
            options.ffmpeg, options.ffprobe, options.device, options.seconds, options.input, options.compare_software,
        ), indent=2))
    except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"{error}\n")
