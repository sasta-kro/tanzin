// Package history owns Tanzin's listening history in PostgreSQL. One row is
// one qualifying listening occurrence; the (user, occurrence) uniqueness
// makes report retries idempotent while distinct later listens of the same
// track stay separate events. Track facts are snapshotted at record time so
// history reads never touch the music engine.
package history

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"tanzin/api/gen/db"
)

// Snapshot carries the display facts of the played track, captured from the
// catalog when the event was recorded.
type Snapshot struct {
	TrackID    string
	Title      string
	Artist     string
	Album      string
	DurationMs int
}

// RecordInput is one qualifying occurrence to store.
type RecordInput struct {
	OccurrenceID string
	Snapshot     Snapshot
	ListenedMs   int
}

// Event is a stored play event as history readers see it.
type Event struct {
	OccurrenceID string
	OccurredAt   time.Time
	Track        Snapshot
	ListenedMs   int
}

// Store implements history persistence on PostgreSQL.
type Store struct {
	queries *db.Queries
}

func NewStore(pool db.DBTX) *Store {
	return &Store{queries: db.New(pool)}
}

// Record stores one play event and reports whether this call created it. A
// duplicate (user, occurrence) pair stores nothing and returns the event
// recorded by the first accepted report.
func (s *Store) Record(ctx context.Context, userID string, in RecordInput) (Event, bool, error) {
	inserted, err := s.queries.InsertPlayEvent(ctx, db.InsertPlayEventParams{
		UserID:          userID,
		OccurrenceID:    in.OccurrenceID,
		TrackID:         in.Snapshot.TrackID,
		TrackTitle:      in.Snapshot.Title,
		TrackArtist:     in.Snapshot.Artist,
		TrackAlbum:      in.Snapshot.Album,
		TrackDurationMs: int32(in.Snapshot.DurationMs),
		ListenedMs:      int32(in.ListenedMs),
	})
	if err == nil {
		return eventFromRow(inserted.OccurrenceID, inserted.TrackID, inserted.TrackTitle, inserted.TrackArtist, inserted.TrackAlbum, inserted.TrackDurationMs, inserted.ListenedMs, inserted.OccurredAt), true, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return Event{}, false, err
	}
	// The insert matched nothing because the occurrence already exists.
	stored, err := s.queries.GetPlayEvent(ctx, db.GetPlayEventParams{
		UserID:       userID,
		OccurrenceID: in.OccurrenceID,
	})
	if err != nil {
		return Event{}, false, err
	}
	return eventFromRow(stored.OccurrenceID, stored.TrackID, stored.TrackTitle, stored.TrackArtist, stored.TrackAlbum, stored.TrackDurationMs, stored.ListenedMs, stored.OccurredAt), false, nil
}

// List returns the account's play events, newest first.
func (s *Store) List(ctx context.Context, userID string, limit, offset int) ([]Event, error) {
	rows, err := s.queries.ListPlayEvents(ctx, db.ListPlayEventsParams{
		UserID: userID,
		Limit:  int32(limit),
		Offset: int32(offset),
	})
	if err != nil {
		return nil, err
	}
	events := make([]Event, 0, len(rows))
	for _, row := range rows {
		events = append(events, eventFromRow(row.OccurrenceID, row.TrackID, row.TrackTitle, row.TrackArtist, row.TrackAlbum, row.TrackDurationMs, row.ListenedMs, row.OccurredAt))
	}
	return events, nil
}

// eventFromRow projects the shared fields of the generated query row types,
// which are distinct named types with identical fields.
func eventFromRow(occurrenceID, trackID, title, artist, album string, durationMs, listenedMs int32, occurredAt time.Time) Event {
	return Event{
		OccurrenceID: occurrenceID,
		OccurredAt:   occurredAt,
		Track: Snapshot{
			TrackID:    trackID,
			Title:      title,
			Artist:     artist,
			Album:      album,
			DurationMs: int(durationMs),
		},
		ListenedMs: int(listenedMs),
	}
}
