import { useEffect, useRef, useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { searchQuery } from '../api/queries';
import { AlbumCard, ArtistCard } from '../components/cards';
import { TrackList } from '../components/TrackList';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';
import { SearchIcon } from '../components/icons';

const DEBOUNCE_MS = 300;

export function SearchPage({ initialQuery }: { initialQuery: string }) {
  const navigate = useNavigate();
  const [text, setText] = useState(initialQuery);
  const timerRef = useRef<number | null>(null);

  // Debounced URL sync keeps results linkable without a request per keypress.
  useEffect(() => {
    if (text === initialQuery) return;
    if (timerRef.current != null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      const trimmed = text.trim();
      void navigate({
        to: '/search',
        search: trimmed.length > 0 ? { q: trimmed } : {},
        replace: true,
      });
    }, DEBOUNCE_MS);
    return () => {
      if (timerRef.current != null) window.clearTimeout(timerRef.current);
    };
  }, [text, initialQuery, navigate]);

  const query = initialQuery.trim();
  const results = useQuery({ ...searchQuery(query), enabled: query.length > 0 });

  return (
    <div className="space-y-8">
      <header>
        <p className="overline">Shared catalog</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Search</h1>
      </header>

      <div className="relative">
        <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-paper-faint">
          <SearchIcon size={17} />
        </span>
        <input
          className="field-input pl-10"
          data-testid="search-input"
          type="search"
          placeholder="Tracks, artists, albums"
          aria-label="Search the shared catalog"
          autoFocus
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>

      {query.length === 0 ? (
        <EmptyState title="Search the shared catalog" hint="Find a track, artist or album to start listening." />
      ) : results.isPending ? (
        <div className="space-y-6">
          <SectionHeader title={`Results for ${query}`} />
          <SkeletonRows count={6} />
        </div>
      ) : results.isError ? (
        <ErrorState message={results.error.message} onRetry={() => void results.refetch()} />
      ) : (
        (() => {
          const data = results.data;
          const empty =
            (data?.tracks?.length ?? 0) === 0 && (data?.artists?.length ?? 0) === 0 && (data?.albums?.length ?? 0) === 0;
          if (empty) {
            return <EmptyState title={`No matches for ${query}`} hint="Check the spelling or try a shorter fragment." />;
          }
          return (
            <div className="space-y-10">
              {(data?.tracks?.length ?? 0) > 0 ? (
                <section aria-label="Matching tracks">
                  <SectionHeader title="Tracks" />
                  <TrackList tracks={data?.tracks ?? []} context={{ label: 'Search results' }} showAlbumColumn />
                </section>
              ) : null}
              {(data?.albums?.length ?? 0) > 0 ? (
                <section aria-label="Matching albums">
                  <SectionHeader title="Albums" />
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                    {(data?.albums ?? []).map((album) => (
                      <AlbumCard key={album.id} album={album} />
                    ))}
                  </div>
                </section>
              ) : null}
              {(data?.artists?.length ?? 0) > 0 ? (
                <section aria-label="Matching artists">
                  <SectionHeader title="Artists" />
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                    {(data?.artists ?? []).map((artist) => (
                      <ArtistCard key={artist.id} artist={artist} />
                    ))}
                  </div>
                </section>
              ) : null}
            </div>
          );
        })()
      )}
    </div>
  );
}
