package api

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/playlistmeta"
)

// stubMetaEntry is one playlist's organization state in the stub store.
type stubMetaEntry struct {
	parent *string
	tags   []playlistmeta.Tag
}

// stubPlaylistMeta mirrors the PostgreSQL store contract in memory: writes
// are serialized per call exactly like the metadata transaction, parent
// assignments refuse cycles by walking the stored chain, and deleting a
// playlist's metadata lands its children back at the root.
type stubPlaylistMeta struct {
	mu    sync.Mutex
	users map[string]map[string]stubMetaEntry
}

func newStubPlaylistMeta() *stubPlaylistMeta {
	return &stubPlaylistMeta{users: map[string]map[string]stubMetaEntry{}}
}

func (s *stubPlaylistMeta) SetOrganization(_ context.Context, userID, playlistID string, parentID *string, tags []playlistmeta.Tag) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	account := s.users[userID]
	if account == nil {
		account = map[string]stubMetaEntry{}
		s.users[userID] = account
	}
	if parentID != nil {
		if _, known := account[*parentID]; !known {
			account[*parentID] = stubMetaEntry{}
		}
		// Visited identifiers bound the walk, mirroring the store's guard:
		// a chain that loops fails closed, and a healthy chain terminates
		// regardless of how many rows exist.
		visited := map[string]bool{playlistID: true}
		current := *parentID
		for {
			if visited[current] {
				return playlistmeta.ErrCycle
			}
			visited[current] = true
			entry, known := account[current]
			if !known || entry.parent == nil {
				break
			}
			current = *entry.parent
		}
	}
	account[playlistID] = stubMetaEntry{parent: parentID, tags: append([]playlistmeta.Tag(nil), tags...)}
	return nil
}

func (s *stubPlaylistMeta) Metadata(_ context.Context, userID string) (map[string]playlistmeta.Meta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	metas := map[string]playlistmeta.Meta{}
	for playlistID, entry := range s.users[userID] {
		var parent *string
		if entry.parent != nil {
			copied := *entry.parent
			parent = &copied
		}
		metas[playlistID] = playlistmeta.Meta{
			PlaylistID: playlistID,
			ParentID:   parent,
			Tags:       append([]playlistmeta.Tag(nil), entry.tags...),
		}
	}
	return metas, nil
}

func (s *stubPlaylistMeta) Delete(_ context.Context, userID, playlistID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	account := s.users[userID]
	if account == nil {
		return nil
	}
	for id, entry := range account {
		if entry.parent != nil && *entry.parent == playlistID {
			detached := stubMetaEntry{parent: nil, tags: entry.tags}
			account[id] = detached
		}
	}
	delete(account, playlistID)
	return nil
}

// rawPlaylistID decodes a public playlist identifier to its engine form.
func rawPlaylistID(t *testing.T, opaque string) string {
	t.Helper()
	encoded := strings.TrimPrefix(opaque, "pl-")
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// putOrganization applies one organization edit through the API and returns
// the recorder for status inspection. An empty parent means the root.
func putOrganization(t *testing.T, h *Handler, token, playlistID string, parent string, tagsJSON string) *httptest.ResponseRecorder {
	t.Helper()
	parentField := "null"
	if parent != "" {
		parentField = `"` + parent + `"`
	}
	body := `{"parent":` + parentField + `,"tags":` + tagsJSON + `}`
	return libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+playlistID+"/organization", body)
}

func postTagFilter(t *testing.T, h *Handler, token, tagsJSON, match string) *httptest.ResponseRecorder {
	t.Helper()
	body := `{"tags":` + tagsJSON + `,"match":"` + match + `"}`
	return libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists/tag-filter", body)
}

func TestPlaylistOrganizationPersistsParentTagsAndChildren(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	parent := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Parent"}`))
	child := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Child"}`))
	grandchild := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Grandchild"}`))

	rec := putOrganization(t, h, token, string(child.Id), string(parent.Id), `["Chill","Focus"]`)
	if rec.Code != http.StatusOK {
		t.Fatalf("parent assignment must succeed, got %d: %s", rec.Code, rec.Body)
	}
	updated := decodeLibrary[genapi.PlaylistDetail](t, rec)
	if updated.ParentId == nil || *updated.ParentId != string(parent.Id) {
		t.Fatalf("child must report its parent, got %+v", updated.ParentId)
	}
	if updated.Tags == nil || len(*updated.Tags) != 2 || (*updated.Tags)[0] != "Chill" {
		t.Fatalf("child must carry its tags with the stored spelling, got %+v", updated.Tags)
	}
	if updated.Children == nil || len(*updated.Children) != 0 {
		t.Fatalf("a childless playlist must report no sub-playlists, got %+v", updated.Children)
	}

	if rec := putOrganization(t, h, token, string(grandchild.Id), string(child.Id), `[]`); rec.Code != http.StatusOK {
		t.Fatalf("grandchild assignment must succeed, got %d: %s", rec.Code, rec.Body)
	}

	// The parent's detail lists its direct sub-playlist; the grandchild
	// stays a sub-playlist of the child, not of the parent.
	parentDetail := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(parent.Id), ""))
	if len(*parentDetail.Children) != 1 || (*parentDetail.Children)[0].Id != child.Id {
		t.Fatalf("parent must list its direct sub-playlist, got %+v", parentDetail.Children)
	}
	childDetail := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(child.Id), ""))
	if len(*childDetail.Children) != 1 || (*childDetail.Children)[0].Id != grandchild.Id {
		t.Fatalf("child must list its direct sub-playlist, got %+v", childDetail.Children)
	}

	// Summaries carry the effective parent and the tags.
	list := decodeLibrary[genapi.PlaylistList](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists", ""))
	byID := map[string]genapi.PlaylistSummary{}
	for _, summary := range list.Playlists {
		byID[summary.Id] = summary
	}
	if summary, ok := byID[string(grandchild.Id)]; !ok || summary.ParentId == nil || *summary.ParentId != string(child.Id) {
		t.Fatalf("listing must report the grandchild under the child, got %+v", byID[string(grandchild.Id)])
	}
	if summary, ok := byID[string(parent.Id)]; !ok || summary.ParentId != nil {
		t.Fatalf("the parent must sit at the root, got %+v", byID[string(parent.Id)])
	}
	if summary, ok := byID[string(grandchild.Id)]; ok && (summary.Tags == nil || len(*summary.Tags) != 0) {
		t.Fatalf("an untagged playlist must report zero tags, got %+v", summary.Tags)
	}

	// Moving to the root keeps descendants and entries intact.
	if rec := putOrganization(t, h, token, string(child.Id), "", `["Focus"]`); rec.Code != http.StatusOK {
		t.Fatalf("move to root must succeed, got %d", rec.Code)
	}
	moved := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(child.Id), ""))
	if moved.ParentId != nil {
		t.Fatalf("moved playlist must sit at the root, got %+v", moved.ParentId)
	}
	if len(*moved.Children) != 1 || (*moved.Children)[0].Id != grandchild.Id {
		t.Fatalf("moving must keep descendants, got %+v", moved.Children)
	}
}

func TestPlaylistOrganizationRejectsCyclesSelfForeignAndMissing(t *testing.T) {
	stub, state := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	outer := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Outer"}`))
	inner := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Inner"}`))
	if rec := putOrganization(t, h, token, string(inner.Id), string(outer.Id), `[]`); rec.Code != http.StatusOK {
		t.Fatalf("setup nesting must succeed, got %d", rec.Code)
	}

	for name, request := range map[string]struct {
		parent string
		tags   string
		status int
	}{
		"self parenting":   {string(outer.Id), `[]`, http.StatusBadRequest},
		"direct cycle":     {string(inner.Id), `[]`, http.StatusBadRequest},
		"missing playlist": {playlistOpaqueID("never-created"), `[]`, http.StatusNotFound},
		"malformed parent": {"zz-malformed", `[]`, http.StatusBadRequest},
	} {
		rec := putOrganization(t, h, token, string(outer.Id), request.parent, request.tags)
		if rec.Code != request.status {
			t.Fatalf("%s must fail with %d, got %d: %s", name, request.status, rec.Code, rec.Body)
		}
	}

	// A foreign parent is invisible: the engine reports another owner, and
	// the organization edit fails with the uniform 404.
	foreign := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Foreign"}`))
	state.playlists[rawPlaylistID(t, string(foreign.Id))].owner = "bob"
	rec := putOrganization(t, h, token, string(outer.Id), string(foreign.Id), `[]`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("a foreign parent must fail with 404, got %d", rec.Code)
	}

	// Every rejection left the stored organization unchanged.
	current := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(inner.Id), ""))
	if current.ParentId == nil || *current.ParentId != string(outer.Id) {
		t.Fatalf("rejected edits must not change the parent, got %+v", current.ParentId)
	}
}

func TestPlaylistOrganizationTagValidation(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Tagged"}`))

	overlong := `["` + strings.Repeat("x", 41) + `"]`
	excess := make([]string, 17)
	for i := range excess {
		excess[i] = "t" + string(rune('a'+i))
	}
	tooMany := `["` + strings.Join(excess, `","`) + `"]`
	for name, body := range map[string]string{
		"omitted field":  `{}`,
		"null field":     `{"tags":null}`,
		"empty label":    `{"tags":["  "]}`,
		"overlong label": `{"tags":` + overlong + `}`,
		"too many tags":  `{"tags":` + tooMany + `}`,
	} {
		rec := libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/organization", body)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s must fail with 400, got %d: %s", name, rec.Code, rec.Body)
		}
	}

	// Trimming and case folding keep one entry per folded spelling.
	rec := putOrganization(t, h, token, string(created.Id), "", `["  Chill  ","CHILL","focus"]`)
	if rec.Code != http.StatusOK {
		t.Fatalf("normalized tags must be accepted, got %d: %s", rec.Code, rec.Body)
	}
	updated := decodeLibrary[genapi.PlaylistDetail](t, rec)
	tags := *updated.Tags
	if len(tags) != 2 || tags[0] != "Chill" || tags[1] != "focus" {
		t.Fatalf("tags must trim and collapse folded duplicates keeping the first spelling, got %+v", tags)
	}
}

// Two individually plausible concurrent moves must never close a cycle: the
// serialized writes make exactly one win and the other fail with the cycle
// rejection, leaving a walkable chain.
func TestPlaylistConcurrentParentMovesCannotFormCycle(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	first := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"First"}`))
	second := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Second"}`))

	results := make(chan int, 2)
	move := func(child, parent string) {
		rec := putOrganization(t, h, token, child, parent, `[]`)
		results <- rec.Code
	}
	go move(string(first.Id), string(second.Id))
	go move(string(second.Id), string(first.Id))

	accepted, rejected := 0, 0
	for range 2 {
		switch status := <-results; status {
		case http.StatusOK:
			accepted++
		case http.StatusBadRequest:
			rejected++
		default:
			t.Fatalf("unexpected move status %d", status)
		}
	}
	if accepted != 1 || rejected != 1 {
		t.Fatalf("expected exactly one accepted move and one cycle rejection, got %d accepted and %d rejected", accepted, rejected)
	}

	// Whatever the order, walking from either playlist must terminate at
	// the root without looping.
	list := decodeLibrary[genapi.PlaylistList](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists", ""))
	parents := map[string]string{}
	for _, summary := range list.Playlists {
		if summary.ParentId != nil {
			parents[summary.Id] = *summary.ParentId
		}
	}
	for _, start := range []string{string(first.Id), string(second.Id)} {
		current := start
		steps := 0
		for range len(parents) + 1 {
			next, ok := parents[current]
			if !ok {
				break
			}
			current = next
			steps++
		}
		if current == start && steps > 0 {
			t.Fatal("the stored organization must never form a cycle")
		}
	}
}

// A parent deleted through Tanzin lands its children back at the root.
func TestPlaylistDeletedParentLeavesChildrenAtRoot(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	parent := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Doomed"}`))
	child := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Survivor"}`))
	if rec := putOrganization(t, h, token, string(child.Id), string(parent.Id), `["Kept"]`); rec.Code != http.StatusOK {
		t.Fatalf("nesting must succeed, got %d", rec.Code)
	}

	if rec := libraryRequest(t, h, token, http.MethodDelete, "/api/v1/playlists/"+string(parent.Id), ""); rec.Code != http.StatusNoContent {
		t.Fatalf("delete must succeed, got %d", rec.Code)
	}

	detail := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists/"+string(child.Id), ""))
	if detail.ParentId != nil {
		t.Fatalf("the surviving child must fall back to the root, got %+v", detail.ParentId)
	}
	if len(*detail.Tags) != 1 || (*detail.Tags)[0] != "Kept" {
		t.Fatalf("the surviving child must keep its own tags, got %+v", detail.Tags)
	}
}

// A parent removed in the engine directly never dangles: reads report the
// surviving child at the root even though its metadata row remains.
func TestPlaylistExternallyMissingParentFallsBackToRoot(t *testing.T) {
	stub, state := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	parent := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Vanishing"}`))
	child := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Stable"}`))
	if rec := putOrganization(t, h, token, string(child.Id), string(parent.Id), `[]`); rec.Code != http.StatusOK {
		t.Fatalf("nesting must succeed, got %d", rec.Code)
	}

	delete(state.playlists, rawPlaylistID(t, string(parent.Id)))

	list := decodeLibrary[genapi.PlaylistList](t, libraryRequest(t, h, token, http.MethodGet, "/api/v1/playlists", ""))
	for _, summary := range list.Playlists {
		if summary.Id == string(child.Id) && summary.ParentId != nil {
			t.Fatalf("a missing parent must read as the root, got %+v", summary.ParentId)
		}
	}
}

func TestPlaylistTagFilterAnyAllDedupAndTruncation(t *testing.T) {
	stub, state := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	createNamed := func(name string, entries string) genapi.PlaylistDetail {
		created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"`+name+`"}`))
		body := `{"trackIds":[` + entries + `],"revision":"` + created.Revision + `"}`
		return decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPut, "/api/v1/playlists/"+string(created.Id)+"/tracks", body))
	}
	t1, t2 := trackOpaqueID("nd-t1"), trackOpaqueID("nd-t2")
	first := createNamed("First", `"`+t1+`","`+t2+`"`)
	second := createNamed("Second", `"`+t2+`","`+t1+`"`)
	third := createNamed("Third", `"`+t1+`"`)
	// Pin the library order deterministically: First, Second, Third.
	base := time.Now()
	state.playlists[rawPlaylistID(t, string(first.Id))].changed = base.Add(2 * time.Hour)
	state.playlists[rawPlaylistID(t, string(second.Id))].changed = base.Add(1 * time.Hour)
	state.playlists[rawPlaylistID(t, string(third.Id))].changed = base

	if rec := putOrganization(t, h, token, string(first.Id), "", `["Chill"]`); rec.Code != http.StatusOK {
		t.Fatalf("tagging must succeed, got %d", rec.Code)
	}
	if rec := putOrganization(t, h, token, string(second.Id), "", `["chill","Focus"]`); rec.Code != http.StatusOK {
		t.Fatalf("tagging must succeed, got %d", rec.Code)
	}
	if rec := putOrganization(t, h, token, string(third.Id), "", `["Focus"]`); rec.Code != http.StatusOK {
		t.Fatalf("tagging must succeed, got %d", rec.Code)
	}

	// Any mode, folded selection: First and Second match; Third does not.
	result := decodeLibrary[genapi.PlaylistTagFilterResult](t, postTagFilter(t, h, token, `["CHILL"]`, "any"))
	if len(result.Playlists) != 2 || result.Playlists[0].Id != first.Id || result.Playlists[1].Id != second.Id {
		t.Fatalf("any mode must match First and Second in library order, got %+v", result.Playlists)
	}
	if len(result.Tracks) != 2 || result.Tracks[0].Title != "Tideglass" || result.Tracks[1].Title != "Low Water Light" {
		t.Fatalf("combined tracks must walk library order and deduplicate, got %+v", result.Tracks)
	}
	if result.Truncated || result.Limit != combinedTracksLimit || result.TrackCount != 2 {
		t.Fatalf("unexpected bounds reporting: %+v", result)
	}

	// All mode: only Second carries both labels, keeping its own order.
	result = decodeLibrary[genapi.PlaylistTagFilterResult](t, postTagFilter(t, h, token, `["chill","FOCUS"]`, "all"))
	if len(result.Playlists) != 1 || result.Playlists[0].Id != second.Id {
		t.Fatalf("all mode must match only Second, got %+v", result.Playlists)
	}
	if len(result.Tracks) != 2 || result.Tracks[0].Title != "Low Water Light" {
		t.Fatalf("all mode must keep the matched playlist's order, got %+v", result.Tracks)
	}
	if result.Match != "all" {
		t.Fatalf("the resolved match mode must be reported, got %q", result.Match)
	}

	// A selection nothing carries is an answered empty state.
	result = decodeLibrary[genapi.PlaylistTagFilterResult](t, postTagFilter(t, h, token, `["nothing"]`, "any"))
	if len(result.Playlists) != 0 || len(result.Tracks) != 0 {
		t.Fatalf("an unmatched selection must answer empty, got %+v", result)
	}

	// An empty selection is a client error.
	if rec := postTagFilter(t, h, token, `[]`, "any"); rec.Code != http.StatusBadRequest {
		t.Fatalf("an empty selection must fail with 400, got %d", rec.Code)
	}

	// The playback bound is explicit: the combination is cut and flagged
	// instead of silently dropping tracks.
	original := combinedTracksLimit
	combinedTracksLimit = 1
	t.Cleanup(func() { combinedTracksLimit = original })
	result = decodeLibrary[genapi.PlaylistTagFilterResult](t, postTagFilter(t, h, token, `["chill"]`, "any"))
	if len(result.Tracks) != 1 || !result.Truncated || result.TrackCount != 1 || result.Limit != 1 {
		t.Fatalf("a combination above the limit must be cut and flagged, got %+v", result)
	}
}

// An unsupported match mode must be an explicit rejection, not a silent fall
// back to the default mode.
func TestPlaylistTagFilterRejectsUnsupportedMatchMode(t *testing.T) {
	stub, _ := newLibraryStub(t)
	h, token := libraryHandler(t, stub, newStubHistoryStore())

	created := decodeLibrary[genapi.PlaylistDetail](t, libraryRequest(t, h, token, http.MethodPost, "/api/v1/playlists", `{"name":"Tagged"}`))
	if rec := putOrganization(t, h, token, string(created.Id), "", `["Chill"]`); rec.Code != http.StatusOK {
		t.Fatalf("tagging must succeed, got %d: %s", rec.Code, rec.Body)
	}
	if rec := postTagFilter(t, h, token, `["chill"]`, "sometimes"); rec.Code != http.StatusBadRequest {
		t.Fatalf("an unsupported match mode must fail with 400, got %d: %s", rec.Code, rec.Body)
	}
	// An empty match string is an unsupported value like any other.
	if rec := postTagFilter(t, h, token, `["chill"]`, ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("an empty match string must fail with 400, got %d: %s", rec.Code, rec.Body)
	}
}
