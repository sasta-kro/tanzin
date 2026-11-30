import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { playlistDetailQuery, searchQuery } from '../api/queries';
import { player } from '../player/controller';
import { trackFromApi } from '../player/queue';
import { usePlaylistEdits, type PlaylistEditOutcome } from '../library/playlists';
import { Artwork } from '../components/Artwork';
import { TrackList } from '../components/TrackList';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RemoveIcon,
  SearchIcon,
  ShuffleIcon,
  TrashIcon,
} from '../components/icons';

// One private playlist with its ordered entries. Repeated tracks stay
// distinct rows; reorder, remove and add all write one new ordered list
// through the server so the engine stays the single source of truth.

function PlaylistHeroArtwork({ tracks, name }: { tracks: Array<{ albumId?: string | null }>; name: string }) {
  const artworkId = tracks.find((track) => track.albumId != null)?.albumId ?? undefined;
  return <Artwork opaqueId={artworkId} alt={`Playlist ${name}`} size={600} className="h-full w-full" />;
}

function AddTracksPanel({ onAdd, disabled }: { onAdd: (trackId: string) => void; disabled: boolean }) {
  const [text, setText] = useState('');
  const query = text.trim();
  const results = useQuery({ ...searchQuery(query), enabled: query.length > 0 });

  return (
    <div className="panel p-4" data-testid="playlist-add-panel">
      <div className="relative">
        <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-paper-faint">
          <SearchIcon size={15} />
        </span>
        <input
          className="field-input pl-10"
          data-testid="playlist-add-search"
          type="search"
          placeholder="Find tracks to add"
          aria-label="Find tracks to add"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      {query.length > 0 && results.isPending ? (
        <SkeletonRows count={3} />
      ) : query.length > 0 && results.isError ? (
        <p className="mt-3 text-xs text-clay-400">{results.error.message}</p>
      ) : query.length > 0 && (results.data?.tracks?.length ?? 0) === 0 ? (
        <p className="mt-3 text-xs text-paper-faint">No matching tracks.</p>
      ) : (results.data?.tracks?.length ?? 0) > 0 ? (
        <div className="mt-3 divide-y divide-white/5">
          {(results.data?.tracks ?? []).map((track) => (
            <div key={track.id} className="flex items-center gap-3 px-1 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-paper">{track.title}</p>
                <p className="truncate text-xs text-paper-dim">
                  {track.artist} from {track.album}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost px-3 py-1 text-xs"
                data-testid={`playlist-add-track-${track.id}`}
                aria-label={`Add ${track.title} to the playlist`}
                disabled={disabled}
                onClick={() => onAdd(track.id)}
              >
                <PlusIcon size={13} />
                Add
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function EditOutcomeBanner({
  outcome,
  onReload,
}: {
  outcome: { ok: false; conflict: boolean; message: string } | null;
  onReload: () => void;
}) {
  if (outcome == null) return null;
  return (
    <div
      className="panel flex flex-col items-start gap-2 px-4 py-3"
      role="status"
      data-testid={outcome.conflict ? 'playlist-conflict' : 'playlist-edit-error'}
    >
      <p className="text-sm text-paper-dim">{outcome.message}</p>
      {outcome.conflict ? (
        <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={onReload}>
          Reload current order
        </button>
      ) : null}
    </div>
  );
}

export function PlaylistPage({ playlistId }: { playlistId: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const detail = useQuery(playlistDetailQuery(playlistId));
  const { rename, setTracks, remove } = usePlaylistEdits(playlistId);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [lastFailure, setLastFailure] = useState<{ ok: false; conflict: boolean; message: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  const applyEdit = (outcome: PlaylistEditOutcome) => {
    if (outcome.ok) {
      setLastFailure(null);
      return true;
    }
    setLastFailure(outcome);
    return false;
  };

  const applyEditOut = (promise: Promise<PlaylistEditOutcome>) => {
    void promise
      .then((outcome) => {
        applyEdit(outcome);
      })
      .catch(() => {
        // A network failure rejects the mutation instead of returning an
        // outcome; the surface must still offer a recoverable retry.
        setLastFailure({ ok: false, conflict: false, message: 'The playlist could not be changed. Check the connection and try again.' });
      });
  };

  // Every edit carries the revision that accompanied the rendered list, so
  // the server compares against the state the listener actually saw.
  const moveEntryTo = (index: number, direction: 'up' | 'down') => {
    const tracks = detail.data?.tracks;
    const revision = detail.data?.revision;
    if (tracks == null || revision == null || setTracks.isPending) return;
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= tracks.length) return;
    const ids = tracks.map((track) => track.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    applyEditOut(setTracks.mutateAsync({ trackIds: ids, revision }));
  };

  const removeEntryAt = (index: number) => {
    const tracks = detail.data?.tracks;
    const revision = detail.data?.revision;
    if (tracks == null || revision == null || setTracks.isPending) return;
    applyEditOut(
      setTracks.mutateAsync({
        trackIds: tracks.filter((_, position) => position !== index).map((track) => track.id),
        revision,
      }),
    );
  };

  const addTrack = (trackId: string) => {
    const tracks = detail.data?.tracks;
    const revision = detail.data?.revision;
    if (tracks == null || revision == null || setTracks.isPending) return;
    applyEditOut(setTracks.mutateAsync({ trackIds: [...tracks.map((track) => track.id), trackId], revision }));
  };

  const submitRename = () => {
    const trimmed = nameDraft.trim();
    const revision = detail.data?.revision;
    if (trimmed.length === 0 || revision == null || rename.isPending) return;
    void rename
      .mutateAsync({ name: trimmed, revision })
      .then((outcome) => {
        if (applyEdit(outcome)) {
          setEditingName(false);
        }
      })
      .catch(() => {
        setLastFailure({ ok: false, conflict: false, message: 'The playlist could not be renamed. Check the connection and try again.' });
      });
  };

  const submitDelete = () => {
    if (deleting || remove.isPending) return;
    setDeleting(true);
    void remove
      .mutateAsync()
      .then(() => {
        void navigate({ to: '/library' });
      })
      .catch(() => {
        setDeleting(false);
        setLastFailure({ ok: false, conflict: false, message: 'The playlist could not be deleted. Try again.' });
      });
  };

  if (detail.isPending) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
          <div className="skeleton h-44 w-44 rounded-[10px]" />
          <div className="space-y-3">
            <div className="skeleton h-10 w-56" />
            <div className="skeleton h-4 w-32" />
          </div>
        </div>
        <SkeletonRows count={4} />
      </div>
    );
  }
  if (detail.isError || detail.data == null) {
    return (
      <ErrorState
        message={detail.error?.message ?? 'This playlist is unavailable.'}
        onRetry={() => void detail.refetch()}
      />
    );
  }

  const playlist = detail.data;
  const metas = playlist.tracks.map(trackFromApi);
  const busy = rename.isPending || setTracks.isPending || remove.isPending;

  return (
    <div className="space-y-8">
      <header className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
        <div className="cover h-44 w-44 shrink-0" data-testid="playlist-hero-artwork">
          <PlaylistHeroArtwork tracks={playlist.tracks} name={playlist.name} />
        </div>
        <div className="min-w-0 flex-1 text-center sm:text-left">
          <p className="overline">Private playlist</p>
          {editingName ? (
            <div className="mt-1 flex max-w-md gap-2" data-testid="playlist-rename-form">
              <input
                className="field-input flex-1"
                data-testid="playlist-rename-input"
                aria-label="Playlist name"
                autoFocus
                maxLength={100}
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitRename();
                  if (event.key === 'Escape') setEditingName(false);
                }}
              />
              <button type="button" className="btn btn-brass px-3 text-xs" disabled={busy} onClick={submitRename}>
                Save
              </button>
              <button
                type="button"
                className="btn btn-ghost px-3 text-xs"
                disabled={busy}
                onClick={() => setEditingName(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <h1 className="display mt-1 truncate text-4xl text-paper sm:text-5xl" data-testid="playlist-title">
              {playlist.name}
            </h1>
          )}
          <p className="mt-2 text-sm text-paper-dim" data-testid="playlist-count">
            {playlist.trackCount} {playlist.trackCount === 1 ? 'track' : 'tracks'}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3 sm:justify-start">
            <button
              type="button"
              className="btn btn-brass"
              data-testid="play-playlist"
              disabled={playlist.tracks.length === 0}
              onClick={() => player.playTrackList(metas, 0)}
            >
              <PlayIcon size={16} />
              Play
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              data-testid="shuffle-playlist"
              disabled={playlist.tracks.length === 0}
              aria-label={`Play ${playlist.name} shuffled`}
              onClick={() => {
                player.playTrackList(metas, 0);
                player.toggleShuffle();
              }}
            >
              <ShuffleIcon size={16} />
              Shuffle
            </button>
            <button
              type="button"
              className="icon-btn"
              data-testid="playlist-rename"
              aria-label={`Rename ${playlist.name}`}
              title="Rename"
              disabled={busy}
              onClick={() => {
                setNameDraft(playlist.name);
                setEditingName(true);
              }}
            >
              <PencilIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn text-clay-400"
              data-testid="playlist-delete"
              aria-label={`Delete ${playlist.name}`}
              title="Delete"
              disabled={busy}
              onClick={submitDelete}
            >
              <TrashIcon size={16} />
            </button>
          </div>
        </div>
      </header>

      <EditOutcomeBanner
        outcome={lastFailure}
        onReload={() => {
          setLastFailure(null);
          void queryClient.invalidateQueries({ queryKey: playlistDetailQuery(playlistId).queryKey });
        }}
      />

      {deleting ? (
        <div className="panel px-4 py-3 text-sm text-paper-dim" role="status">
          Deleting the playlist.
        </div>
      ) : null}

      <section aria-labelledby="playlist-tracks-heading">
        <SectionHeader
          title="Tracks"
          id="playlist-tracks-heading"
          action={
            <button
              type="button"
              className="btn btn-ghost px-3 py-1 text-xs"
              data-testid="playlist-toggle-add"
              disabled={busy}
              onClick={() => setShowAdd((value) => !value)}
            >
              {showAdd ? 'Close' : 'Add tracks'}
            </button>
          }
        />
        {showAdd ? <div className="mb-4"><AddTracksPanel onAdd={addTrack} disabled={busy} /></div> : null}
        {playlist.tracks.length === 0 ? (
          <EmptyState
            title="This playlist is empty"
            hint="Use Add tracks to search the catalog and build the order. The same track can appear twice."
          />
        ) : (
          <TrackList
            tracks={playlist.tracks}
            context={{ label: playlist.name }}
            showAlbumColumn
            rowActions={(track, index) => (
              <>
                <button
                  type="button"
                  className="icon-btn"
                  data-testid="playlist-move-up"
                  aria-label={`Move ${track.title} up`}
                  disabled={busy}
                  onClick={() => moveEntryTo(index, 'up')}
                >
                  <ChevronUpIcon size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  data-testid="playlist-move-down"
                  aria-label={`Move ${track.title} down`}
                  disabled={busy}
                  onClick={() => moveEntryTo(index, 'down')}
                >
                  <ChevronDownIcon size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn text-clay-400"
                  data-testid="playlist-remove"
                  aria-label={`Remove ${track.title} from the playlist`}
                  disabled={busy}
                  onClick={() => removeEntryAt(index)}
                >
                  <RemoveIcon size={14} />
                </button>
              </>
            )}
          />
        )}
      </section>

      <p className="text-xs text-paper-faint">
        <Link to="/library" className="hover:text-brass-300 hover:underline">
          Back to the library
        </Link>
      </p>
    </div>
  );
}
