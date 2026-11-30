#!/usr/bin/env bash
# Generates the deterministic test fixture library under tests/fixtures/music.
# Audio is synthesized with ffmpeg (sine tones with aecho) and carries full
# album/artist/track metadata. Requires ffmpeg on the host.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ALBUMS="$ROOT/tests/fixtures/music/albums"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

command -v ffmpeg >/dev/null 2>&1 || { echo "ffmpeg is required (brew install ffmpeg)" >&2; exit 1; }

if [ -f "$ALBUMS/Hana Ferro/Wool and Neon/01 Wool and Neon.flac" ] && [ "$FORCE" -eq 0 ]; then
    echo "fixtures already present, use --force to regenerate"
    exit 0
fi

mkdir -p "$ALBUMS/Kesh Harbor/Tideglass" "$ALBUMS/Hana Ferro/Wool and Neon"

# Album layout arguments are relative to the library root, so generation runs
# from there regardless of the caller's working directory.
cd "$ALBUMS"

gen_mp3() { # dir file duration freq meta...
    local dir="$1" file="$2" dur="$3" freq="$4"; shift 4
    local meta=()
    local kv
    for kv in "$@"; do meta+=( -metadata "$kv" ); done
    ffmpeg -nostdin -v error -y -f lavfi -i "sine=frequency=$freq:duration=$dur:sample_rate=44100" \
        -af "aecho=0.7:0.6:60:0.35,volume=0.55" \
        -ac 2 -ar 44100 -map_metadata -1 "${meta[@]}" \
        -id3v2_version 3 -write_id3v1 1 -fflags +bitexact -flags +bitexact "$dir/$file"
}

gen_flac() { # dir file duration freq meta...
    local dir="$1" file="$2" dur="$3" freq="$4"; shift 4
    local meta=()
    local kv
    for kv in "$@"; do meta+=( -metadata "$kv" ); done
    ffmpeg -nostdin -v error -y -f lavfi -i "sine=frequency=$freq:duration=$dur:sample_rate=44100" \
        -af "aecho=0.6:0.5:80:0.3,volume=0.5" \
        -ac 2 -ar 44100 -map_metadata -1 "${meta[@]}" \
        -fflags +bitexact -flags +bitexact "$dir/$file"
}

# Album 1: Kesh Harbor - Tideglass (MP3)
gen_mp3 "Kesh Harbor/Tideglass" "01 Tideglass.mp3" 72 220 \
    'artist=Kesh Harbor' 'album_artist=Kesh Harbor' 'album=Tideglass' 'title=Tideglass' 'track=1' 'date=2026' 'genre=Ambient' 'disc=1'
gen_mp3 "Kesh Harbor/Tideglass" "02 Low Water Light.mp3" 18 330 \
    'artist=Kesh Harbor' 'album_artist=Kesh Harbor' 'album=Tideglass' 'title=Low Water Light' 'track=2' 'date=2026' 'genre=Ambient' 'disc=1'
gen_mp3 "Kesh Harbor/Tideglass" "03 North Pier.mp3" 18 440 \
    'artist=Kesh Harbor' 'album_artist=Kesh Harbor' 'album=Tideglass' 'title=North Pier' 'track=3' 'date=2026' 'genre=Ambient' 'disc=1'
gen_mp3 "Kesh Harbor/Tideglass" "04 Ballast Hymn.mp3" 18 550 \
    'artist=Kesh Harbor' 'album_artist=Kesh Harbor' 'album=Tideglass' 'title=Ballast Hymn' 'track=4' 'date=2026' 'genre=Ambient' 'disc=1'

# Album 2: Hana Ferro - Wool and Neon (one seekable FLAC + two MP3)
gen_flac "Hana Ferro/Wool and Neon" "01 Wool and Neon.flac" 180 262 \
    'artist=Hana Ferro' 'album_artist=Hana Ferro' 'album=Wool and Neon' 'title=Wool and Neon' 'track=1' 'date=2025' 'genre=Electronic' 'disc=1'
gen_flac "Hana Ferro/Wool and Neon" "02 Static Bouquet.mp3" 15 392 \
    'artist=Hana Ferro' 'album_artist=Hana Ferro' 'album=Wool and Neon' 'title=Static Bouquet' 'track=2' 'date=2025' 'genre=Electronic' 'disc=1'
gen_flac "Hana Ferro/Wool and Neon" "03 Copper Kettle.mp3" 15 494 \
    'artist=Hana Ferro' 'album_artist=Hana Ferro' 'album=Wool and Neon' 'title=Copper Kettle' 'track=3' 'date=2025' 'genre=Electronic' 'disc=1'

# Artwork placeholders so cover art resolution has real files.
for artist in "Kesh Harbor" "Hana Ferro"; do
    ffmpeg -nostdin -v error -y -f lavfi -i "testsrc2=size=300x300:rate=1" -frames:v 1 "$artist/cover.jpg"
    ffmpeg -nostdin -v error -y -f lavfi -i "testsrc2=size=96x96:rate=1" -frames:v 1 "$artist/artist.png"
done

echo "fixtures generated under tests/fixtures/music:"
find "$ALBUMS" -type f | sort
