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

# Lyric sidecars for the increment 05 checks, written idempotently so an
# existing fixture library gains lyrics without regenerating audio. Variants:
# synced line stamps, unsynced bare text and malformed stamps that must not
# crash the lyrics path.
write_lrc() {
    local path="$1"
    shift
    if [ -f "$path" ]; then
        return 0
    fi
    cat > "$path"
}

mkdir -p "$ALBUMS/Kesh Harbor/Tideglass" "$ALBUMS/Hana Ferro/Wool and Neon"
write_lrc "$ALBUMS/Kesh Harbor/Tideglass/01 Tideglass.lrc" <<'EOF'
[00:01.00]The harbor holds its breath at dusk
[00:06.50]Salt writes lines along the wall
[00:12.00]Every wave repeats a name
[00:18.00]The tide keeps what it takes
[00:24.00]Glass along the waterline
[00:30.50]Low water knows the pier
[00:37.00]Far bell answers far bell
[00:44.00]Night folds the anchor chain
[00:51.50]The lighthouse counts to four
[00:58.00]Rest comes with the undertow
EOF
write_lrc "$ALBUMS/Kesh Harbor/Tideglass/02 Low Water Light.lrc" <<'EOF'
A plain unsynced fixture lyric
Written without any time stamps
Rendered line by line
EOF
write_lrc "$ALBUMS/Kesh Harbor/Tideglass/04 Ballast Hymn.lrc" <<'EOF'
[not-a-timestamp] This line carries a broken stamp
[99:99.999] An absurd stamp far beyond the duration
[00:04.00] A valid tail line still syncs
EOF
write_lrc "$ALBUMS/Hana Ferro/Wool and Neon/01 Wool and Neon.lrc" <<'EOF'
[00:02.00]Wool and neon, the night is warm
[00:09.00]Static hums beneath the skin
[00:16.00]Every window glows the same
[00:23.00]The street repeats its single song
[00:31.00]Hold the freq, hold the line
[00:39.00]Wool and neon, wool and neon
[00:47.00]Signals cross above the square
[00:55.00]Color drains out of the sky
[01:04.00]Rain rewrites the marquee signs
[01:13.00]Wool and neon, hold the line
[01:22.00]The speaker breathes in stereo
[01:31.00]Morning waits outside the loop
[01:40.00]One more chorus, one more drive
[01:50.00]Wool and neon, fade to grey
EOF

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
