package api

import (
	"net/http"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/problem"
)

// ListMySessions implements GET /api/v1/me/sessions. An account holder sees
// only the sessions of the account the request authenticated.
func (h *Handler) ListMySessions(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	entries, err := h.store.ListSessionsForUser(r.Context(), session.UserID)
	if err != nil {
		h.logger.Error("session listing failed", "error", err)
		problem.Write(w, r, http.StatusInternalServerError, "Session listing failed.")
		return
	}
	sessions := make([]genapi.SessionInfo, 0, len(entries))
	for _, entry := range entries {
		id, err := uuid.Parse(entry.ID)
		if err != nil {
			// Session rows are UUID strings by construction; a parse failure
			// would mean corrupted rows, which must not leak as a 500-shaped
			// listing. Skip the malformed entry defensively.
			continue
		}
		sessions = append(sessions, genapi.SessionInfo{
			Id:        openapi_types.UUID(id),
			CreatedAt: entry.CreatedAt,
			ExpiresAt: entry.ExpiresAt,
		})
	}
	writeJSON(w, http.StatusOK, genapi.SessionList{Sessions: sessions})
}

// RevokeMySession implements DELETE /api/v1/me/sessions/{sessionId}. The
// ownership predicate is in the query itself, so unknown and foreign session
// identifiers fail identically with 404.
func (h *Handler) RevokeMySession(w http.ResponseWriter, r *http.Request, sessionId genapi.SessionId) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	revoked, err := h.store.RevokeSessionForUser(r.Context(), uuid.UUID(sessionId).String(), session.UserID)
	if err != nil {
		h.logger.Error("session revocation failed", "error", err)
		problem.Write(w, r, http.StatusInternalServerError, "Session revocation failed.")
		return
	}
	if !revoked {
		problem.Write(w, r, http.StatusNotFound, "Session not found.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ListAccountSessions implements GET
// /api/v1/admin/accounts/{accountId}/sessions.
func (h *Handler) ListAccountSessions(w http.ResponseWriter, r *http.Request, accountId genapi.AccountId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	id := uuid.UUID(accountId).String()
	if _, err := h.admin.Account(r.Context(), id); err != nil {
		h.mapStoreProblem(w, r, err, "Account not found.")
		return
	}
	entries, err := h.store.ListSessionsForUser(r.Context(), id)
	if err != nil {
		h.logger.Error("session listing failed", "error", err)
		problem.Write(w, r, http.StatusInternalServerError, "Session listing failed.")
		return
	}
	sessions := make([]genapi.SessionInfo, 0, len(entries))
	for _, entry := range entries {
		parsed, err := uuid.Parse(entry.ID)
		if err != nil {
			continue
		}
		sessions = append(sessions, genapi.SessionInfo{
			Id:        openapi_types.UUID(parsed),
			CreatedAt: entry.CreatedAt,
			ExpiresAt: entry.ExpiresAt,
		})
	}
	writeJSON(w, http.StatusOK, genapi.SessionList{Sessions: sessions})
}

// RevokeAccountSession implements DELETE
// /api/v1/admin/accounts/{accountId}/sessions/{sessionId}. The query pairs
// the session with the account, so a valid session identifier under the wrong
// account fails with the same 404 as an unknown one.
func (h *Handler) RevokeAccountSession(w http.ResponseWriter, r *http.Request, accountId genapi.AccountId, sessionId genapi.SessionId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	revoked, err := h.store.RevokeSessionForUser(r.Context(), uuid.UUID(sessionId).String(), uuid.UUID(accountId).String())
	if err != nil {
		h.logger.Error("session revocation failed", "error", err)
		problem.Write(w, r, http.StatusInternalServerError, "Session revocation failed.")
		return
	}
	if !revoked {
		problem.Write(w, r, http.StatusNotFound, "Session not found.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
