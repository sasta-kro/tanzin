import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { playerStore } from '../player/store';
import { trackLyricsQuery } from '../api/queries';
import { activeLyricLineIndex, isSyncedLyrics, type LyricLineView } from '../player/lyrics';

const FOLLOW_PAUSE_MS = 4000;

// How far a smooth programmatic scroll is allowed to emit scroll events
// before manual-scroll detection takes over again.
const SELF_SCROLL_GRACE_MS = 800;

function lineIsOutOfView(container: HTMLElement, line: HTMLElement): boolean {
  const box = container.getBoundingClientRect();
  const rect = line.getBoundingClientRect();
  return rect.bottom < box.top + 8 || rect.top > box.bottom - 8;
}

function centerOn(container: HTMLElement, line: HTMLElement): void {
  const target = line.offsetTop - container.clientHeight / 2 + line.clientHeight / 2;
  container.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
}

// Now playing lyrics. Content is untrusted text rendered as plain text
// nodes. Synced lines highlight against the player clock and auto-follow it;
// manual scrolling pauses the follow briefly and offers the way back. A
// track without lyrics renders nothing, so the full player stays usable.
export function LyricsPanel({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  const queue = playerStore((state) => state.queue);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);
  const positionMs = playerStore((state) => state.positionMs);
  const lyrics = useQuery({ ...trackLyricsQuery(entry?.track.id ?? ''), enabled: entry != null });

  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeLineRef = useRef<HTMLParagraphElement | null>(null);
  const followPausedUntilRef = useRef(0);
  const selfScrollUntilRef = useRef(0);
  const [away, setAway] = useState(false);

  const lines: LyricLineView[] = useMemo(
    () => (lyrics.data?.lines ?? []).map((line) => ({ startMs: line.startMs ?? null, text: line.text })),
    [lyrics.data],
  );
  const synced = isSyncedLyrics(lines);
  const activeIndex = synced ? activeLyricLineIndex(lines, positionMs) : -1;
  const trackId = entry?.track.id;

  // Follow the current line whenever the listener has not scrolled away.
  useEffect(() => {
    if (!synced || activeIndex < 0) return;
    if (performance.now() < followPausedUntilRef.current) return;
    const container = containerRef.current;
    const line = activeLineRef.current;
    if (container == null || line == null) return;
    selfScrollUntilRef.current = performance.now() + SELF_SCROLL_GRACE_MS;
    centerOn(container, line);
    setAway(false);
  }, [activeIndex, synced, trackId]);

  // A new track resets the follow pause and the scroll position.
  useEffect(() => {
    followPausedUntilRef.current = 0;
    setAway(false);
    containerRef.current?.scrollTo({ top: 0 });
  }, [trackId]);

  if (entry == null || lyrics.isPending || lyrics.isError) return null;
  if (lines.length === 0) return null;

  const handleScroll = () => {
    if (performance.now() < selfScrollUntilRef.current) return;
    const container = containerRef.current;
    const line = activeLineRef.current;
    if (container == null || line == null) return;
    if (lineIsOutOfView(container, line)) {
      followPausedUntilRef.current = performance.now() + FOLLOW_PAUSE_MS;
      setAway(true);
      return;
    }
    setAway(false);
  };

  const returnToCurrentLine = () => {
    followPausedUntilRef.current = 0;
    setAway(false);
    const container = containerRef.current;
    const line = activeLineRef.current;
    if (container == null || line == null) return;
    selfScrollUntilRef.current = performance.now() + SELF_SCROLL_GRACE_MS;
    centerOn(container, line);
  };

  return (
    <section className={`panel p-4 sm:p-5 ${className}`} aria-label={t('lyrics.title')} data-testid="lyrics-panel">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-paper-dim">{t('lyrics.title')}</h3>
        {away && synced ? (
          <button
            type="button"
            className="btn btn-ghost px-3 py-1 text-xs"
            data-testid="lyrics-return"
            onClick={returnToCurrentLine}
          >
            {t('lyrics.returnToCurrent')}
          </button>
        ) : null}
      </div>
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="lyrics-scroll relative max-h-72 space-y-3 overflow-y-auto pr-1"
        data-testid="lyrics-scroll"
      >
        {lines.map((line, index) => {
          const active = index === activeIndex;
          return (
            <p
              key={`${index}-${line.startMs ?? 'plain'}`}
              ref={active ? activeLineRef : undefined}
              data-testid={active ? 'lyrics-active' : 'lyrics-line'}
              className={`lyrics-line ${active ? 'lyrics-line-active' : 'lyrics-line-idle'}`}
            >
              {line.text}
            </p>
          );
        })}
      </div>
    </section>
  );
}
