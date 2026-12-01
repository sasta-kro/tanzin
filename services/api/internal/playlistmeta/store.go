// Package playlistmeta owns Tanzin's per-account playlist organization
// metadata in PostgreSQL: the optional parent assignment and the custom
// tags of each playlist, keyed to the account and the engine playlist
// identifier. The engine keeps owning names, entries and revisions; nothing
// here mirrors that state.
//
// Parent changes run in one transaction that takes an exclusive lock on the
// moved playlist's row and shared locks on every playlist it walks on the
// ancestor chain. Two moves that would close a cycle therefore serialize
// inside PostgreSQL: the loser re-reads the chain under the winner's commit
// and is rejected, and a deadlock between competing walks aborts one
// transaction with a retryable error instead of committing a cycle.
package playlistmeta

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"tanzin/api/gen/db"
)

// ErrCycle reports that the requested parent assignment would nest a
// playlist inside its own descendants, or that stored metadata already
// forms a chain without a root.
var ErrCycle = errors.New("playlist parent assignment would form a cycle")

// ErrConcurrentOrganization reports that a competing parent move won the
// race (the transaction was aborted as a deadlock victim). The caller
// reloads and retries.
var ErrConcurrentOrganization = errors.New("playlist organization changed concurrently")

// Tag is one custom playlist label: the stored display spelling next to
// the case-folded key used for matching and uniqueness.
type Tag struct {
	Display string
	Folded  string
}

// Meta is the organization state of one playlist: its optional parent and
// its tags in storage order. A playlist without a metadata row has a nil
// entry, which reads as root with zero tags.
type Meta struct {
	PlaylistID string
	ParentID   *string
	Tags       []Tag
}

// Store implements playlist organization persistence on PostgreSQL.
type Store struct {
	pool *pgxpool.Pool
}

func NewStore(pool *pgxpool.Pool) *Store {
	return &Store{pool: pool}
}

// SetOrganization replaces one playlist's parent assignment and full tag
// list atomically. The caller has already validated engine ownership of
// both playlists; this method enforces the structural rules that only the
// database can decide under concurrency.
func (s *Store) SetOrganization(ctx context.Context, userID, playlistID string, parentID *string, tags []Tag) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		queries := db.New(tx)
		// The chain walk can never legitimately visit more links than the
		// account has metadata rows; exceeding that bound means stored
		// state already loops and must fail closed.
		rowCount, err := queries.CountPlaylistMeta(ctx, userID)
		if err != nil {
			return err
		}
		if err := queries.UpsertPlaylistMetaAnchor(ctx, db.UpsertPlaylistMetaAnchorParams{
			UserID: userID, PlaylistID: playlistID,
		}); err != nil {
			return err
		}
		if _, err := queries.LockPlaylistMetaForUpdate(ctx, db.LockPlaylistMetaForUpdateParams{
			UserID: userID, PlaylistID: playlistID,
		}); err != nil {
			return err
		}
		if parentID != nil {
			if err := walkAncestors(ctx, queries, userID, playlistID, *parentID, int(rowCount)); err != nil {
				return err
			}
		}
		if err := queries.SetPlaylistParent(ctx, db.SetPlaylistParentParams{
			UserID: userID, PlaylistID: playlistID, ParentPlaylistID: parentID,
		}); err != nil {
			return err
		}
		return replaceTags(ctx, queries, userID, playlistID, tags)
	})
	return translateTxError(err)
}

// walkAncestors share-locks the ancestor chain above the proposed parent
// and refuses the move when it reaches the playlist being moved. The
// shared locks block a concurrent parent change of any walked playlist
// until this transaction finishes, so the check cannot interleave with a
// competing move and still commit.
func walkAncestors(ctx context.Context, queries *db.Queries, userID, playlistID, parentID string, bound int) error {
	if err := queries.UpsertPlaylistMetaAnchor(ctx, db.UpsertPlaylistMetaAnchorParams{
		UserID: userID, PlaylistID: parentID,
	}); err != nil {
		return err
	}
	current := parentID
	for step := 0; step < bound+1; step++ {
		if current == playlistID {
			return ErrCycle
		}
		row, err := queries.ShareLockPlaylistMeta(ctx, db.ShareLockPlaylistMetaParams{
			UserID: userID, PlaylistID: current,
		})
		if err != nil {
			return err
		}
		if row.ParentPlaylistID == nil {
			return nil
		}
		current = *row.ParentPlaylistID
	}
	// Every account playlist was visited without reaching a root, so the
	// stored chain loops already.
	return ErrCycle
}

// replaceTags swaps the whole tag list of one playlist inside the caller's
// transaction.
func replaceTags(ctx context.Context, queries *db.Queries, userID, playlistID string, tags []Tag) error {
	if err := queries.DeletePlaylistTags(ctx, db.DeletePlaylistTagsParams{
		UserID: userID, PlaylistID: playlistID,
	}); err != nil {
		return err
	}
	for _, tag := range tags {
		if err := queries.InsertPlaylistTag(ctx, db.InsertPlaylistTagParams{
			UserID: userID, PlaylistID: playlistID, Tag: tag.Display, TagFolded: tag.Folded,
		}); err != nil {
			return err
		}
	}
	return nil
}

// Metadata returns the organization state of every playlist the account
// has organized. Playlists without metadata are absent from the map.
func (s *Store) Metadata(ctx context.Context, userID string) (map[string]Meta, error) {
	queries := db.New(s.pool)
	parents, err := queries.ListPlaylistParents(ctx, userID)
	if err != nil {
		return nil, err
	}
	tags, err := queries.ListPlaylistTags(ctx, userID)
	if err != nil {
		return nil, err
	}
	metas := make(map[string]Meta, len(parents))
	for _, row := range parents {
		metas[row.PlaylistID] = Meta{PlaylistID: row.PlaylistID, ParentID: row.ParentPlaylistID}
	}
	for _, row := range tags {
		meta, ok := metas[row.PlaylistID]
		if !ok {
			continue
		}
		meta.Tags = append(meta.Tags, Tag{Display: row.Tag, Folded: row.TagFolded})
		metas[row.PlaylistID] = meta
	}
	for id, meta := range metas {
		if len(meta.Tags) == 0 {
			meta.Tags = []Tag{}
			metas[id] = meta
		}
	}
	return metas, nil
}

// Delete removes one playlist's metadata and lands its direct children
// back at the root in the same transaction. Deleting unknown metadata is a
// no-op, so a playlist deleted in the engine directly can be cleaned up
// whenever Tanzin next observes it.
func (s *Store) Delete(ctx context.Context, userID, playlistID string) error {
	return translateTxError(pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		queries := db.New(tx)
		if _, err := queries.DetachPlaylistChildren(ctx, db.DetachPlaylistChildrenParams{
			UserID: userID, ParentPlaylistID: &playlistID,
		}); err != nil {
			return err
		}
		_, err := queries.DeletePlaylistMeta(ctx, db.DeletePlaylistMetaParams{
			UserID: userID, PlaylistID: playlistID,
		})
		return err
	}))
}

// translateTxError surfaces the concurrency outcomes callers must react to
// and leaves every other failure as a plain storage error.
func translateTxError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, ErrCycle) {
		return err
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && (pgErr.Code == "40P01" || pgErr.Code == "40001") {
		return ErrConcurrentOrganization
	}
	return err
}
