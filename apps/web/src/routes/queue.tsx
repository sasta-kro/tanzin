import { Link } from '@tanstack/react-router';
import { player } from '../player/controller';
import { playerStore } from '../player/store';
import { Artwork } from '../components/Artwork';
import { SeekBar, TransportControls, VolumeControl } from '../components/controls';
import { QueueList } from '../components/QueueList';
import { EmptyState, SectionHeader } from '../components/states';

// Now playing: the full playback surface with the editable queue beneath it.
export function NowPlayingPage() {
  const queue = playerStore((state) => state.queue);
  const entry = queue.entries.find((candidate) => candidate.uid === queue.currentUid);

  return (
    <div className="space-y-10">
      <header>
        <p className="overline">Now playing</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Queue</h1>
      </header>

      {entry == null ? (
        <EmptyState
          title="Nothing is playing"
          hint="Start an album from the library or queue a track to see it here."
        />
      ) : (
        <section className="flex flex-col items-center gap-6 md:flex-row md:items-start md:gap-10" data-testid="now-playing-hero">
          <div className="cover w-full max-w-[300px] shrink-0 self-center">
            <Artwork
              opaqueId={entry.track.albumId ?? entry.track.id}
              alt={`Artwork for ${entry.track.title}`}
              size={600}
              className="aspect-square h-full w-full"
            />
          </div>
          <div className="w-full min-w-0 flex-1">
            <p className="text-xs font-semibold uppercase tracking-widest text-paper-faint">Playing now</p>
            <h2 className="display mt-2 text-2xl text-paper sm:text-3xl" data-testid="now-playing-title">
              {entry.track.title}
            </h2>
            <p className="mt-1 text-sm text-paper-dim">
              {entry.track.artistId != null ? (
                <Link to="/artists/$artistId" params={{ artistId: entry.track.artistId }} className="text-brass-300 hover:underline">
                  {entry.track.artist}
                </Link>
              ) : (
                entry.track.artist
              )}
              {entry.track.albumId != null ? (
                <>
                  {' '}
                  from{' '}
                  <Link to="/albums/$albumId" params={{ albumId: entry.track.albumId }} className="text-paper hover:underline">
                    {entry.track.album}
                  </Link>
                </>
              ) : null}
            </p>
            <div className="mt-6">
              <SeekBar testid="seek-lg" large />
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-6 md:justify-start">
              <TransportControls size="lg" />
              <div className="hidden sm:block">
                <VolumeControl />
              </div>
            </div>
          </div>
        </section>
      )}

      <section aria-label="Editable queue">
        <SectionHeader
          title="Up next"
          action={
            queue.entries.length > 0 ? (
              <button
                type="button"
                className="btn btn-ghost px-3 py-1 text-xs"
                data-testid="clear-queue"
                onClick={() => player.clearQueue()}
              >
                Clear queue
              </button>
            ) : null
          }
        />
        <QueueList />
      </section>
    </div>
  );
}
