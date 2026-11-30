import { useInfiniteQuery } from '@tanstack/react-query';
import { historyPagesQuery } from '../api/queries';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';

// One listening occurrence is one event: repeated listens of the same track
// appear as separate rows, newest first. History is scoped server-side to
// the signed-in account.
function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function HistoryPage() {
  const history = useInfiniteQuery(historyPagesQuery());
  const events = history.data?.pages.flat() ?? [];

  return (
    <div className="space-y-8">
      <header>
        <p className="overline">Private library</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Listening history</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">
          One entry per qualifying listen. A track listened to again later appears again, and every entry belongs to
          this account alone.
        </p>
      </header>

      {history.isPending ? (
        <SkeletonRows count={6} />
      ) : history.isError ? (
        <ErrorState message={history.error.message} onRetry={() => void history.refetch()} />
      ) : events.length === 0 ? (
        <EmptyState
          title="No listening history yet"
          hint="A play is recorded once a track has actually played long enough. Seeks and skips do not count."
        />
      ) : (
        <section aria-label="Play events">
          <SectionHeader
            title="Plays"
            action={
              history.hasNextPage ? (
                <button
                  type="button"
                  className="btn btn-ghost px-3 py-1 text-xs"
                  data-testid="load-more-history"
                  disabled={history.isFetchingNextPage}
                  onClick={() => void history.fetchNextPage()}
                >
                  {history.isFetchingNextPage ? 'Loading' : 'Load more'}
                </button>
              ) : null
            }
          />
          <div role="list" aria-label="Play events" className="divide-y divide-white/5" data-testid="history-list">
            {events.map((event, index) => (
              <div
                role="listitem"
                key={`${event.occurrenceId}-${index}`}
                data-testid="history-row"
                className="row-hover flex items-center gap-3 rounded-lg px-2 py-2"
              >
                <span className="timecode w-10 text-right" data-testid="history-day">
                  {formatDay(event.occurredAt)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-paper">{event.track.title}</p>
                  <p className="truncate text-xs text-paper-dim">
                    {event.track.artist} from {event.track.album}
                  </p>
                </div>
                <span className="timecode w-12 text-right">{Math.round(event.listenedMs / 1000)}s</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
