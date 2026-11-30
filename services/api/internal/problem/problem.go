package problem

import (
	"encoding/json"
	"net/http"

	"tanzin/api/internal/requestid"
)

// Problem is an RFC 9457 Problem Details response. Details never carry
// upstream URLs, SQL text or credential material.
type Problem struct {
	Type      string `json:"type"`
	Title     string `json:"title"`
	Status    int    `json:"status"`
	Detail    string `json:"detail,omitempty"`
	Instance  string `json:"instance,omitempty"`
	RequestID string `json:"requestId,omitempty"`
}

// Write renders a problem response. The request identifier is echoed as an
// extension member so clients can correlate failures with service logs.
func Write(w http.ResponseWriter, r *http.Request, status int, detail string) {
	title := http.StatusText(status)
	if title == "" {
		title = "Error"
	}
	p := Problem{
		Type:   "about:blank",
		Title:  title,
		Status: status,
		Detail: detail,
	}
	if r != nil {
		p.Instance = r.URL.Path
		p.RequestID = requestid.FromContext(r.Context())
	}
	writeRaw(w, status, p)
}

// WriteBytes renders a pre-encoded problem payload, used by the media proxy
// where the response is produced without access to the handler writer.
func WriteBytes(w http.ResponseWriter, status int, detail string) {
	title := http.StatusText(status)
	if title == "" {
		title = "Error"
	}
	writeRaw(w, status, Problem{Type: "about:blank", Title: title, Status: status, Detail: detail})
}

func writeRaw(w http.ResponseWriter, status int, p Problem) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(p)
}
