#!/bin/sh
# Repeated, low-level calibration tone. No network media.
set -eu
ff=${FFMPEG:-ffmpeg}
out=$1
mkdir -p "$out"
"$ff" -nostdin -loglevel error -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=5.12' -af volume=0.06 -ac 2 -c:a aac -b:a 64k "$out/tone.m4a"
"$ff" -nostdin -loglevel error -stream_loop -1 -i "$out/tone.m4a" -t 7200 -c copy -movflags +empty_moov+default_base_moof+global_sidx -frag_duration 4000000 "$out/long.mp4"
"$ff" -nostdin -loglevel error -f lavfi -i 'anullsrc=r=48000:cl=stereo' -t 3900 -c:a aac -metadata title=M17Silent "$out/quiet.m4a"
