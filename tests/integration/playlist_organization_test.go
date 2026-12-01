// Increment 11 acceptance checks for nested and tagged playlists, verified
// against the running Compose stack with the real PostgreSQL metadata store.
package integration

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
)

// playlistOrganizationBody is the PUT organization request and the parts of
// the responses the organization checks read.
type playlistOrganizationBody struct {
	Parent *string  `json:"parent"`
	Tags   []string `json:"tags"`
}

type organizationSummary struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	TrackCount int      `json:"trackCount"`
	ParentID   *string  `json:"parentId"`
	Tags       []string `json:"tags"`
}

type organizationDetail struct {
	playlistDetailBody
	ParentID  *string               `json:"parentId"`
	Tags      []string              `json:"tags"`
	Children  []organizationSummary `json:"children"`
	Playlists []organizationSummary `json:"playlists"`
}

type tagFilterBody struct {
	Tags  []string `json:"tags"`
	Match string   `json:"match"`
}

type tagFilterResult struct {
	Match      string                `json:"match"`
	Playlists  []organizationSummary `json:"playlists"`
	Tracks     []trackRef            `json:"tracks"`
	TrackCount int                   `json:"trackCount"`
	Limit      int                   `json:"limit"`
	Truncated  bool                  `json:"truncated"`
}

func putOrganization(t *testing.T, cookie *http.Cookie, playlistID string, parent *string, tags []string) (*http.Response, []byte) {
	t.Helper()
	if tags == nil {
		tags = []string{}
	}
	payload, _ := json.Marshal(playlistOrganizationBody{Parent: parent, Tags: tags})
	return authedJSON(t, http.MethodPut, "/api/v1/playlists/"+playlistID+"/organization", cookie, payload)
}

func postTagFilter(t *testing.T, cookie *http.Cookie, tags []string, match string) (*http.Response, []byte) {
	t.Helper()
	payload, _ := json.Marshal(tagFilterBody{Tags: tags, Match: match})
	return authedJSON(t, http.MethodPost, "/api/v1/playlists/tag-filter", cookie, payload)
}

func decodeOrganizationDetail(t *testing.T, body []byte) organizationDetail {
	t.Helper()
	var detail organizationDetail
	if err := json.Unmarshal(body, &detail); err != nil {
		t.Fatalf("decoding organization detail: %v (%s)", err, truncate(string(body)))
	}
	return detail
}

func trackPointer(value string) *string { return &value }

// Playlists created before the organization feature keep working without
// metadata: they list at the root with zero tags, receive a parent and tags
// through the organization endpoint, nest one level deeper, and lose
// nothing when they move again.
func TestPlaylistOrganizationNestingTagsAndMoves(t *testing.T) {
	alice := session(t, userAlice, passAlice)

	wool := findTrack(t, alice, "Wool and Neon", "Wool and Neon")["id"].(string)
	copper := findTrack(t, alice, "Copper Kettle", "Copper Kettle")["id"].(string)

	parent := createPlaylist(t, alice, "Org Parent")
	child := createPlaylist(t, alice, "Org Child")
	grandchild := createPlaylist(t, alice, "Org Grandchild")
	defer func() {
		for _, playlist := range []playlistDetailBody{grandchild, child, parent} {
			resp, _ := authedRequest(t, http.MethodDelete, "/api/v1/playlists/"+playlist.ID, alice, map[string]string{"Origin": allowedOrgn})
			if resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusNotFound {
				t.Logf("cleanup delete of %s failed: %d", playlist.ID, resp.StatusCode)
			}
		}
	}()

	setPlaylistTracks(t, alice, parent.ID, []string{wool, copper}, parent.Revision)
	setPlaylistTracks(t, alice, child.ID, []string{copper, wool}, child.Revision)
	setPlaylistTracks(t, alice, grandchild.ID, []string{wool}, grandchild.Revision)

	// A freshly created playlist sits at the root with zero tags: the same
	// state every playlist created before this increment keeps.
	resp, body := getPlaylist(t, alice, parent.ID)
	expectStatus(t, resp, http.StatusOK, "read fresh playlist", body)
	fresh := decodeOrganizationDetail(t, body)
	if fresh.ParentID != nil || len(fresh.Tags) != 0 {
		t.Fatalf("a playlist without metadata must list at the root with zero tags, got parent %+v tags %+v", fresh.ParentID, fresh.Tags)
	}

	// Nest the child under the parent and tag it; the grandchild goes under
	// the child so the chain is two levels deep.
	resp, body = putOrganization(t, alice, child.ID, trackPointer(parent.ID), []string{"Chill", "Focus"})
	expectStatus(t, resp, http.StatusOK, "nest child", body)
	nested := decodeOrganizationDetail(t, body)
	if nested.ParentID == nil || *nested.ParentID != parent.ID {
		t.Fatalf("child must report its parent, got %+v", nested.ParentID)
	}
	if len(nested.Tags) != 2 || nested.Tags[0] != "Chill" {
		t.Fatalf("child must carry its stored tag spellings, got %+v", nested.Tags)
	}
	resp, body = putOrganization(t, alice, grandchild.ID, trackPointer(child.ID), []string{"focus"})
	expectStatus(t, resp, http.StatusOK, "nest grandchild", body)

	// The parent's detail lists its direct sub-playlist, and the chain from
	// the grandchild resolves through the child.
	resp, body = getPlaylist(t, alice, parent.ID)
	expectStatus(t, resp, http.StatusOK, "read parent", body)
	parentDetail := decodeOrganizationDetail(t, body)
	if len(parentDetail.Children) != 1 || parentDetail.Children[0].ID != child.ID {
		t.Fatalf("parent must list its direct sub-playlist, got %+v", parentDetail.Children)
	}
	if parentDetail.Children[0].ParentID == nil || *parentDetail.Children[0].ParentID != parent.ID {
		t.Fatalf("the sub-playlist summary must carry the effective parent, got %+v", parentDetail.Children[0].ParentID)
	}

	// Cycles, self-parenting and unknown parents are uniform rejections.
	resp, body = putOrganization(t, alice, parent.ID, trackPointer(parent.ID), nil)
	expectStatus(t, resp, http.StatusBadRequest, "self parenting", body)
	resp, body = putOrganization(t, alice, parent.ID, trackPointer(grandchild.ID), nil)
	expectStatus(t, resp, http.StatusBadRequest, "descendant parenting", body)
	if !strings.Contains(string(body), "nesting cycle") {
		t.Fatalf("descendant parent should be rejected as a cycle: %s", body)
	}
	resp, body = putOrganization(t, alice, parent.ID, trackPointer("pl-bogus"), nil)
	expectStatus(t, resp, http.StatusBadRequest, "malformed parent", body)
	resp, body = putOrganization(t, alice, parent.ID, trackPointer("pl-Qm9ndXNfbm90X3JlYWw"), nil)
	expectStatus(t, resp, http.StatusNotFound, "unknown parent", body)
	resp, body = getPlaylist(t, alice, child.ID)
	expectStatus(t, resp, http.StatusOK, "child unchanged after rejections", body)
	if current := decodeOrganizationDetail(t, body); current.ParentID == nil || *current.ParentID != parent.ID {
		t.Fatalf("rejected edits must not change the parent, got %+v", current.ParentID)
	}

	// Moving the child to the root keeps its descendant and its entries.
	resp, body = putOrganization(t, alice, child.ID, nil, []string{"Focus"})
	expectStatus(t, resp, http.StatusOK, "move child to root", body)
	moved := decodeOrganizationDetail(t, body)
	if moved.ParentID != nil {
		t.Fatalf("moved child must sit at the root, got %+v", moved.ParentID)
	}
	if len(moved.Children) != 1 || moved.Children[0].ID != grandchild.ID {
		t.Fatalf("moving must keep descendants, got %+v", moved.Children)
	}
	if len(moved.Tracks) != 2 || moved.Tracks[0].Title != "Copper Kettle" {
		t.Fatalf("moving must keep entries and order, got %+v", moved.Tracks)
	}

	// Deleting the parent of a nested playlist lands the survivor at the
	// root; deleting the child here detaches the grandchild.
	resp, body = putOrganization(t, alice, grandchild.ID, trackPointer(child.ID), nil)
	expectStatus(t, resp, http.StatusOK, "re-nest grandchild", body)
	resp, body = authedRequest(t, http.MethodDelete, "/api/v1/playlists/"+child.ID, alice, map[string]string{"Origin": allowedOrgn})
	expectStatus(t, resp, http.StatusNoContent, "delete child", body)
	resp, body = getPlaylist(t, alice, grandchild.ID)
	expectStatus(t, resp, http.StatusOK, "read grandchild after parent delete", body)
	if survivor := decodeOrganizationDetail(t, body); survivor.ParentID != nil {
		t.Fatalf("the surviving playlist must fall back to the root, got %+v", survivor.ParentID)
	}
}

// Another listener's playlist is invisible as a parent, and two concurrent
// parent moves that would close a cycle produce exactly one accepted move
// against the real PostgreSQL serialization.
func TestPlaylistOrganizationCrossAccountAndConcurrentMoves(t *testing.T) {
	alice := session(t, userAlice, passAlice)
	bob := session(t, userBob, passBob)

	first := createPlaylist(t, alice, "Race First")
	second := createPlaylist(t, alice, "Race Second")
	foreign := createPlaylist(t, bob, "Race Foreign")
	defer func() {
		for _, cleanup := range []struct {
			id     string
			cookie *http.Cookie
		}{{first.ID, alice}, {second.ID, alice}, {foreign.ID, bob}} {
			resp, _ := authedRequest(t, http.MethodDelete, "/api/v1/playlists/"+cleanup.id, cleanup.cookie, map[string]string{"Origin": allowedOrgn})
			if resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusNotFound {
				t.Logf("cleanup delete of %s failed: %d", cleanup.id, resp.StatusCode)
			}
		}
	}()

	// A foreign parent is invisible exactly like an unknown playlist.
	resp, body := putOrganization(t, alice, first.ID, trackPointer(foreign.ID), nil)
	expectStatus(t, resp, http.StatusNotFound, "foreign parent", body)

	// Two moves that would nest each playlist under the other: one wins,
	// the other is rejected, and the stored chain never loops.
	results := make(chan int, 2)
	var start sync.WaitGroup
	start.Add(1)
	move := func(child, parent string) {
		start.Wait()
		resp, _ := putOrganization(t, alice, child, trackPointer(parent), nil)
		results <- resp.StatusCode
	}
	go move(first.ID, second.ID)
	go move(second.ID, first.ID)
	start.Done()

	accepted, rejected := 0, 0
	for range 2 {
		switch status := <-results; status {
		case http.StatusOK:
			accepted++
		case http.StatusBadRequest, http.StatusConflict:
			// The cycle rejection, or a deadlock-aborted loser that the
			// contract tells to retry.
			rejected++
		default:
			t.Fatalf("unexpected move status %d", status)
		}
	}
	if accepted != 1 || rejected != 1 {
		t.Fatalf("expected exactly one accepted move and one rejection, got %d accepted and %d rejected", accepted, rejected)
	}

	resp, body = authedRequest(t, http.MethodGet, "/api/v1/playlists", alice, nil)
	expectStatus(t, resp, http.StatusOK, "list after race", body)
	var list struct {
		Playlists []organizationSummary `json:"playlists"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("decoding playlist list: %v", err)
	}
	parents := map[string]string{}
	for _, summary := range list.Playlists {
		if summary.ParentID != nil {
			parents[summary.ID] = *summary.ParentID
		}
	}
	for _, startID := range []string{first.ID, second.ID} {
		current := startID
		steps := 0
		for range len(parents) + 1 {
			next, ok := parents[current]
			if !ok {
				break
			}
			current = next
			steps++
		}
		if current == startID && steps > 0 {
			t.Fatal("the stored organization must never form a cycle")
		}
	}
}

// The tag filter selects playlists case-insensitively in any and all modes,
// combines their entries in library order with first-occurrence
// deduplication, and reports an explicit bound.
func TestPlaylistTagFilterSelectionAndCombinedTracks(t *testing.T) {
	alice := session(t, userAlice, passAlice)

	wool := findTrack(t, alice, "Wool and Neon", "Wool and Neon")["id"].(string)
	copper := findTrack(t, alice, "Copper Kettle", "Copper Kettle")["id"].(string)
	static := findTrack(t, alice, "Static Bouquet", "Static Bouquet")["id"].(string)

	one := createPlaylist(t, alice, "Filter One")
	two := createPlaylist(t, alice, "Filter Two")
	three := createPlaylist(t, alice, "Filter Three")
	defer func() {
		for _, playlist := range []playlistDetailBody{one, two, three} {
			resp, _ := authedRequest(t, http.MethodDelete, "/api/v1/playlists/"+playlist.ID, alice, map[string]string{"Origin": allowedOrgn})
			if resp.StatusCode != http.StatusNoContent && resp.StatusCode != http.StatusNotFound {
				t.Logf("cleanup delete of %s failed: %d", playlist.ID, resp.StatusCode)
			}
		}
	}()

	setPlaylistTracks(t, alice, one.ID, []string{wool, copper}, one.Revision)
	setPlaylistTracks(t, alice, two.ID, []string{copper, static}, two.Revision)
	setPlaylistTracks(t, alice, three.ID, []string{wool}, three.Revision)
	tagSuffix := one.ID[:min(20, len(one.ID))]
	chill := "Chill " + tagSuffix
	focus := "Focus " + tagSuffix
	for _, fixture := range []struct {
		id   string
		tags []string
	}{{one.ID, []string{chill}}, {two.ID, []string{strings.ToLower(chill), focus}}, {three.ID, []string{"Road " + tagSuffix}}} {
		resp, body := putOrganization(t, alice, fixture.id, nil, fixture.tags)
		expectStatus(t, resp, http.StatusOK, "tag fixture playlist", body)
	}

	// Recently changed order comes from the engine. Edits within the same
	// timestamp can tie, so compare with the actual library listing.
	resp, body := authedRequest(t, http.MethodGet, "/api/v1/playlists", alice, nil)
	expectStatus(t, resp, http.StatusOK, "list before tag filter", body)
	var list struct {
		Playlists []organizationSummary `json:"playlists"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatalf("decoding playlist list: %v", err)
	}
	var matchingIDs []string
	for _, playlist := range list.Playlists {
		if playlist.ID == one.ID || playlist.ID == two.ID {
			matchingIDs = append(matchingIDs, playlist.ID)
		}
	}
	if len(matchingIDs) != 2 {
		t.Fatalf("both fixture playlists must appear in the library, got %v", matchingIDs)
	}

	// Any mode with a folded label matches the two carrying spellings of it.
	resp, body = postTagFilter(t, alice, []string{strings.ToUpper(chill)}, "any")
	expectStatus(t, resp, http.StatusOK, "tag filter any", body)
	var result tagFilterResult
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatalf("decoding tag filter result: %v", err)
	}
	if len(result.Playlists) != 2 || result.Playlists[0].ID != matchingIDs[0] || result.Playlists[1].ID != matchingIDs[1] {
		t.Fatalf("any mode must match both tagged playlists in library order %v, got %+v", matchingIDs, result.Playlists)
	}
	expectedTracks := []string{"Wool and Neon", "Copper Kettle", "Static Bouquet"}
	if matchingIDs[0] == two.ID {
		expectedTracks = []string{"Copper Kettle", "Static Bouquet", "Wool and Neon"}
	}
	if result.TrackCount != 3 || !titlesEqual(trackTitles(playlistTracks(result)), expectedTracks) {
		t.Fatalf("combined tracks must walk library order and deduplicate, got %v", trackTitles(playlistTracks(result)))
	}
	if result.Truncated || result.Limit != 1000 {
		t.Fatalf("untruncated selections must report the explicit bound, got %+v", result)
	}

	// All mode needs every selected label.
	resp, body = postTagFilter(t, alice, []string{strings.ToLower(chill), strings.ToUpper(focus)}, "all")
	expectStatus(t, resp, http.StatusOK, "tag filter all", body)
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatalf("decoding tag filter result: %v", err)
	}
	if len(result.Playlists) != 1 || result.Playlists[0].ID != two.ID {
		t.Fatalf("all mode must match only the playlist carrying every label, got %+v", result.Playlists)
	}
	if !titlesEqual(trackTitles(playlistTracks(result)), []string{"Copper Kettle", "Static Bouquet"}) {
		t.Fatalf("all mode must keep the matched playlist's order, got %v", trackTitles(playlistTracks(result)))
	}

	// An empty selection is a client error and an unmatched one answers
	// empty.
	resp, body = postTagFilter(t, alice, []string{}, "any")
	expectStatus(t, resp, http.StatusBadRequest, "empty selection", body)
	resp, body = postTagFilter(t, alice, []string{"nothing " + tagSuffix}, "any")
	expectStatus(t, resp, http.StatusOK, "unmatched selection", body)
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatalf("decoding tag filter result: %v", err)
	}
	if len(result.Playlists) != 0 || len(result.Tracks) != 0 {
		t.Fatalf("an unmatched selection must answer empty, got %+v", result)
	}
}

// playlistTracks adapts the filter result's track list to the shared title
// helper.
func playlistTracks(result tagFilterResult) playlistDetailBody {
	return playlistDetailBody{Tracks: result.Tracks}
}

func mustBody(t *testing.T, resp *http.Response, body []byte) []byte {
	t.Helper()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", resp.StatusCode, truncate(string(body)))
	}
	return body
}
