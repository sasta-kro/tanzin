import { useLayoutEffect, useMemo, useRef, useState } from 'react';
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

function prefersReducedMotion(): boolean {
  if (typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Brings the timed line to about the second visible row of the viewport so
// the line above it stays in context and upcoming lines remain legible
// below. Trailing space inside the scroll container lets the closing lines
// of a song reach the same anchor.
function leadLine(container: HTMLElement, line: HTMLElement, immediate = false): void {
  const lead = Math.min(line.offsetHeight + 12, 52);
  const relativeTop = line.getBoundingClientRect().top - container.getBoundingClientRect().top;
  const target = Math.max(0, container.scrollTop + relativeTop - lead);
  const jump = immediate || Math.abs(target - container.scrollTop) >= container.clientHeight;
  container.scrollTo({ top: target, behavior: jump || prefersReducedMotion() ? 'instant' : 'smooth' });
}

function useLyricsLines(trackId: string | undefined) {
  const lyrics = useQuery({ ...trackLyricsQuery(trackId ?? ''), enabled: trackId != null });
  const lines: LyricLineView[] = useMemo(
    () => (lyrics.data?.lines ?? []).map((line) => ({ startMs: line.startMs ?? null, text: line.text })),
    [lyrics.data],
  );
  return { lyrics, lines };
}

// The lyrics themselves: loading, unavailable and empty states, the synced
// highlight against the player clock, auto-follow with the current line led
// near the top, and the manual-scroll pause with its way back. Shared by the
// inline Now Playing panel and the browsing lyrics pane. Content is
// untrusted text rendered as plain text nodes.
export function LyricsBody({
  trackId,
  className = '',
  scrollClassName = '',
  compact = false,
}: {
  trackId: string | undefined;
  // Layout of the outer wrapper and the bounded scroll viewport differs
  // per surface: the inline panel caps the viewport height, the pane fills
  // a flex column.
  className?: string;
  scrollClassName?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const { lyrics, lines } = useLyricsLines(trackId);
  const positionMs = playerStore((state) => state.positionMs);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeLineRef = useRef<HTMLParagraphElement | null>(null);
  const tailRef = useRef<HTMLDivElement | null>(null);
  const followPausedUntilRef = useRef(0);
  const selfScrollUntilRef = useRef(0);
  const [away, setAway] = useState(false);

  const synced = isSyncedLyrics(lines);
  const activeIndex = synced ? activeLyricLineIndex(lines, positionMs) : -1;

  // Reset before following a track that already has a saved playback position.
  useLayoutEffect(() => {
    followPausedUntilRef.current = 0;
    selfScrollUntilRef.current = 0;
    setAway(false);
    containerRef.current?.scrollTo({ top: 0, behavior: 'instant' });
  }, [trackId]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const tail = tailRef.current;
    if (!synced || container == null || tail == null) return;
    const update = () => {
      tail.style.height = `${container.clientHeight}px`;
      const line = activeLineRef.current;
      if (line == null || performance.now() < followPausedUntilRef.current) return;
      selfScrollUntilRef.current = performance.now() + SELF_SCROLL_GRACE_MS;
      leadLine(container, line, true);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [synced, trackId, lyrics.data]);

  // Follow the current line whenever the listener has not scrolled away.
  useLayoutEffect(() => {
    if (!synced || activeIndex < 0) return;
    if (performance.now() < followPausedUntilRef.current) return;
    const container = containerRef.current;
    const line = activeLineRef.current;
    if (container == null || line == null) return;
    selfScrollUntilRef.current = performance.now() + SELF_SCROLL_GRACE_MS;
    leadLine(container, line);
    setAway(false);
  }, [activeIndex, synced, trackId]);

  if (trackId == null) return null;

  if (lyrics.isPending) {
    return (
      <div className="space-y-3 pr-1" role="status" data-testid="lyrics-loading" aria-busy="true">
        <span className="sr-only">{t('lyrics.loading')}</span>
        {Array.from({ length: compact ? 4 : 6 }, (_, index) => (
          <div key={index} className="skeleton h-4" style={{ width: `${58 + ((index * 13) % 36)}%` }} />
        ))}
      </div>
    );
  }

  if (lyrics.isError) {
    return (
      <div className="flex flex-wrap items-center gap-3 py-2" role="status" data-testid="lyrics-unavailable">
        <p className="min-w-0 flex-1 text-sm text-paper-dim">{t('lyrics.unavailable')}</p>
        <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={() => void lyrics.refetch()}>
          {t('common.retry')}
        </button>
      </div>
    );
  }

  if (lines.length === 0) {
    return (
      <p className="py-2 text-sm text-paper-dim" data-testid="lyrics-empty">
        {t('lyrics.empty')}
      </p>
    );
  }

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
    leadLine(container, line, true);
  };

  return (
    <div className={`relative ${className}`}>
      {away && synced ? (
        <button
          type="button"
          className="btn btn-ghost lyrics-return px-3 py-1 text-xs"
          data-testid="lyrics-return"
          onClick={returnToCurrentLine}
        >
          {t('lyrics.returnToCurrent')}
        </button>
      ) : null}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className={`lyrics-scroll space-y-3 overflow-y-auto pr-1 ${scrollClassName}`}
        data-synced={synced}
        data-testid="lyrics-scroll"
        tabIndex={0}
        aria-label={t('lyrics.title')}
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
        {synced ? <div ref={tailRef} aria-hidden="true" /> : null}
      </div>
    </div>
  );
}

// Now playing lyrics section. The id gives the Now Playing jump control a
// direct scroll target.
export function LyricsPanel({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  const queue = playerStore((state) => state.queue);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);

  if (entry == null) return null;
  return (
    <section
      id="now-playing-lyrics"
      tabIndex={-1}
      className={`panel p-4 sm:p-5 ${className}`}
      aria-label={t('lyrics.title')}
      data-testid="lyrics-panel"
    >
      <h3 className="mb-3 text-sm font-semibold text-paper-dim">{t('lyrics.title')}</h3>
      <LyricsBody trackId={entry.track.id} scrollClassName="lyrics-scroll-inline" />
    </section>
  );
}
