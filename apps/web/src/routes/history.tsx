import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { historyPagesQuery } from '../api/queries';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';
import { formatDay, formatSecondsShort } from '../lib/format';
import { useUiLocale } from '../i18n';

// One listening occurrence is one event: repeated listens of the same track
// appear as separate rows, newest first. History is scoped server-side to
// the signed-in account.
export function HistoryPage() {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const history = useInfiniteQuery(historyPagesQuery());
  const events = history.data?.pages.flat() ?? [];

  return (
    <div className="space-y-8">
      <header>

        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">{t('history.title')}</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">{t('history.intro')}</p>
      </header>

      {history.isPending ? (
        <SkeletonRows count={6} />
      ) : history.isError ? (
        <ErrorState message={history.error.message} onRetry={() => void history.refetch()} />
      ) : events.length === 0 ? (
        <EmptyState
          title={t('history.empty')}
          hint={t('history.emptyHint')}
        />
      ) : (
        <section aria-label={t('history.eventsRegion')}>
          <SectionHeader
            title={t('history.plays')}
            action={
              history.hasNextPage ? (
                <button
                  type="button"
                  className="btn btn-ghost px-3 py-1 text-xs"
                  data-testid="load-more-history"
                  disabled={history.isFetchingNextPage}
                  onClick={() => void history.fetchNextPage()}
                >
                  {history.isFetchingNextPage ? t('common.loading') : t('history.loadMore')}
                </button>
              ) : null
            }
          />
          <div role="list" aria-label={t('history.eventsRegion')} className="divide-y divide-white/5" data-testid="history-list">
            {events.map((event, index) => (
              <div
                role="listitem"
                key={`${event.occurrenceId}-${index}`}
                data-testid="history-row"
                className="row-hover flex items-center gap-3 rounded-lg px-2 py-2"
              >
                <span className="timecode w-10 text-right" data-testid="history-day">
                  {formatDay(event.occurredAt, locale)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-paper">
                    <Link
                      to="/tracks/$trackId"
                      params={{ trackId: event.track.id }}
                      className="hover:text-brass-300 hover:underline"
                    >
                      {event.track.title}
                    </Link>
                  </p>
                  <p className="truncate text-xs text-paper-dim">
                    {t('playlist.fromAlbum', { artist: event.track.artist, album: event.track.album })}
                  </p>
                </div>
                <span className="timecode w-12 text-right">
                  {formatSecondsShort(Math.round(event.listenedMs / 1000), locale)}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
