import { useTranslation } from 'react-i18next';
import { Link } from '@tanstack/react-router';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { formatMs } from '../lib/format';
import { EmptyState } from './states';
import { PlayingIndicator } from './controls';
import { ChevronDownIcon, ChevronUpIcon, PlayIcon, RemoveIcon } from './icons';

// The full editable queue in play order. Duplicate tracks appear once per
// occurrence and every row is controlled by its own uid.
export function QueueList() {
  const { t } = useTranslation();
  const queue = playerStore((state) => state.queue);
  const ordered = queue.order
    .map((uid) => queue.entries.find((entry) => entry.uid === uid))
    .filter((entry): entry is NonNullable<typeof entry> => entry != null);

  if (ordered.length === 0) {
    return (
      <EmptyState
        title={t('queue.empty')}
        hint={t('queue.queueEmptyHint')}
      />
    );
  }

  return (
    <ol role="list" aria-label={t('queue.queueRegion')} className="divide-y divide-white/5" data-testid="queue-list">
      {ordered.map((entry, index) => {
        const isCurrent = queue.currentUid === entry.uid;
        return (
          <li
            key={entry.uid}
            role="listitem"
            data-testid="queue-row"
            data-entry-uid={entry.uid}
            className={`row-hover flex items-center gap-3 rounded-lg px-2 py-2 ${isCurrent ? 'bg-ink-800' : ''}`}
          >
            <span className="timecode w-6 text-right" aria-hidden>
              {isCurrent ? <PlayingIndicator /> : index + 1}
            </span>
            <div className="min-w-0 flex-1">
              <p
                className={`truncate text-sm font-semibold ${isCurrent ? 'text-brass-300' : 'text-paper'}`}
                data-testid="queue-row-title"
              >
                <Link
                  to="/tracks/$trackId"
                  params={{ trackId: entry.track.id }}
                  className="hover:underline"
                >
                  {entry.track.title}
                </Link>
              </p>
              <p className="truncate text-xs text-paper-dim">
                {entry.track.artist}
              </p>
            </div>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                className="icon-btn"
                data-testid="queue-play"
                aria-label={isCurrent ? t('queueList.playAgain', { title: entry.track.title }) : t('queueList.play', { title: entry.track.title })}
                onClick={() => player.jumpToEntry(entry.uid)}
              >
                <PlayIcon size={15} />
              </button>
              <button
                type="button"
                className="icon-btn"
                data-testid="queue-move-up"
                aria-label={t('queueList.moveUp', { title: entry.track.title })}
                disabled={index === 0}
                onClick={() => player.moveQueueEntry(entry.uid, 'up')}
              >
                <ChevronUpIcon size={15} />
              </button>
              <button
                type="button"
                className="icon-btn"
                data-testid="queue-move-down"
                aria-label={t('queueList.moveDown', { title: entry.track.title })}
                disabled={index === ordered.length - 1}
                onClick={() => player.moveQueueEntry(entry.uid, 'down')}
              >
                <ChevronDownIcon size={15} />
              </button>
              <button
                type="button"
                className="icon-btn"
                data-testid="queue-remove"
                aria-label={t('queueList.remove', { title: entry.track.title })}
                onClick={() => player.removeQueueEntry(entry.uid)}
              >
                <RemoveIcon size={15} />
              </button>
            </div>
            <span className="timecode w-12 text-right">{formatMs(entry.track.durationMs)}</span>
          </li>
        );
      })}
    </ol>
  );
}
