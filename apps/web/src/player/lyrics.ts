// Pure lyric view helpers. Lyric content arrives from the API already
// sanitized and, when synced, sorted by start offset; the client only picks
// the line that matches the player clock.

export interface LyricLineView {
  startMs: number | null;
  text: string;
}

// The line the playback clock sits on: the last line whose start offset is
// at or before the position. -1 before the first line starts.
export function activeLyricLineIndex(lines: LyricLineView[], positionMs: number): number {
  let active = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const start = lines[index].startMs;
    if (start == null) continue;
    if (start > positionMs) break;
    active = index;
  }
  return active;
}

export function isSyncedLyrics(lines: LyricLineView[]): boolean {
  return lines.length > 0 && lines.every((line) => line.startMs != null);
}
