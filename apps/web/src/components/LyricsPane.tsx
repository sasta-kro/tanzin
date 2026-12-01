import { useTranslation } from 'react-i18next';
import { playerStore } from '../player/store';
import { Artwork } from './Artwork';
import { LyricsBody } from './LyricsPanel';
import { CloseIcon } from './icons';

// Right-hand lyrics pane for browsing: a compact identification of the
// current track, a close control, and the shared lyric body. The pane is
// mounted by the shell beside the content area; the shell owns its width,
// resize divider and single-visible-lyrics-view rule.
export function LyricsPane({ width, onClose }: { width: number; onClose: () => void }) {
  const { t } = useTranslation();
  const queue = playerStore((state) => state.queue);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);
  if (entry == null) return null;

  return (
    <aside
      id="listening-lyrics"
      className="lyrics-pane theme-chrome hidden shrink-0 flex-col lg:flex"
      style={{ width: `${width}px` }}
      aria-label={t('lyrics.title')}
      data-testid="lyrics-pane"
    >
      <header className="flex items-center gap-3 px-4 pb-3 pt-4">
        <div className="cover h-11 w-11 shrink-0">
          <Artwork opaqueId={entry.track.albumId ?? entry.track.id} alt="" size={96} className="h-full w-full" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-paper" data-testid="lyrics-pane-track">
            {entry.track.title}
          </p>
          <p className="truncate text-xs text-paper-dim">{entry.track.artist}</p>
        </div>
        <button
          type="button"
          className="icon-btn shrink-0"
          data-testid="lyrics-pane-close"
          aria-label={t('lyrics.close')}
          title={t('lyrics.close')}
          onClick={onClose}
        >
          <CloseIcon size={17} />
        </button>
      </header>
      <div className="lyrics-pane-body flex min-h-0 flex-1 flex-col px-4 pb-4">
        <h2 className="mb-2 text-sm font-semibold text-paper-dim">{t('lyrics.title')}</h2>
        <LyricsBody
          trackId={entry.track.id}
          className="flex h-full min-h-0 flex-col"
          scrollClassName="min-h-0 flex-1"
          compact
        />
      </div>
    </aside>
  );
}
