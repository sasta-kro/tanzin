package api

import (
	"errors"
	"log/slog"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/accounts"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/httpx"
	"tanzin/api/internal/problem"
)

const (
	// One hour is the shortest useful window for a person to redeem, one
	// week the longest sensible exposure for a private service.
	invitationTTLBoundsHour = time.Hour
	invitationTTLMaxHours   = 168
	invitationTTLDefault    = invitationTTLMaxHours * invitationTTLBoundsHour
	redeemTokenMaxRunes     = 256
)

// IssueInvitation implements POST /api/v1/admin/invitations. The token is
// returned exactly once and never stored in clear form. The origin check
// runs before the rate limiter so cross-site requests fail closed without
// consuming or observing limiter state.
func (h *Handler) IssueInvitation(w http.ResponseWriter, r *http.Request) {
	session, ok := h.requireAdmin(w, r)
	if !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	if allowed, retryAfter := h.inviteLimiter.Allow(httpx.ClientAddrFromContext(r.Context())); !allowed {
		w.Header().Set("Retry-After", formatSeconds(retryAfter))
		problem.Write(w, r, http.StatusTooManyRequests, "Too many invitation operations. Try again later.")
		return
	}
	var body genapi.IssueInvitationJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLoginBodyBytes) {
		return
	}
	ttl := invitationTTLDefault
	if body.ExpiresInHours != nil {
		if *body.ExpiresInHours < 1 || *body.ExpiresInHours > invitationTTLMaxHours {
			problem.Write(w, r, http.StatusBadRequest, "Invitation lifetime must be between 1 and 168 hours.")
			return
		}
		ttl = time.Duration(*body.ExpiresInHours) * invitationTTLBoundsHour
	}

	issued, err := h.admin.IssueInvitation(r.Context(), uuid.UUID(body.AccountId).String(), session.UserID, ttl)
	if err != nil {
		h.mapStoreProblem(w, r, err, "Account not found.")
		return
	}
	invitationID, err := uuid.Parse(issued.ID)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "issued invitation identifier malformed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Invitation failed.")
		return
	}
	accountID, err := uuid.Parse(issued.AccountID)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "issued invitation account malformed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Invitation failed.")
		return
	}
	writeJSON(w, http.StatusCreated, genapi.InvitationIssued{
		Id:        openapi_types.UUID(invitationID),
		AccountId: openapi_types.UUID(accountID),
		Username:  issued.Username,
		ExpiresAt: issued.ExpiresAt,
		Token:     issued.Token,
	})
}

// ListInvitations implements GET /api/v1/admin/invitations. Only invitation
// metadata is exposed; the token itself is not retrievable after issuance.
func (h *Handler) ListInvitations(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	rows, err := h.admin.Invitations(r.Context())
	if err != nil {
		h.mapStoreProblem(w, r, err, "Invitations unavailable.")
		return
	}
	list := make([]genapi.Invitation, 0, len(rows))
	for _, row := range rows {
		invitationID, err := uuid.Parse(row.ID)
		if err != nil {
			continue
		}
		accountID, err := uuid.Parse(row.AccountID)
		if err != nil {
			continue
		}
		list = append(list, genapi.Invitation{
			Id:         openapi_types.UUID(invitationID),
			AccountId:  openapi_types.UUID(accountID),
			Username:   row.Username,
			Status:     genapi.InvitationStatus(row.Status()),
			CreatedAt:  row.CreatedAt,
			ExpiresAt:  row.ExpiresAt,
			RedeemedAt: row.RedeemedAt,
			RevokedAt:  row.RevokedAt,
		})
	}
	writeJSON(w, http.StatusOK, genapi.InvitationList{Invitations: list})
}

// RevokeInvitation implements DELETE /api/v1/admin/invitations/{invitationId}.
// Revocation cannot undo an activation: redeemed invitations refuse.
func (h *Handler) RevokeInvitation(w http.ResponseWriter, r *http.Request, invitationId genapi.InvitationId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	err := h.admin.RevokeInvitation(r.Context(), uuid.UUID(invitationId).String())
	if err != nil {
		if errors.Is(err, accounts.ErrInvitationRedeemed) {
			problem.Write(w, r, http.StatusConflict, err.Error())
			return
		}
		h.mapStoreProblem(w, r, err, "Invitation not found.")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// RedeemInvitation implements POST /api/v1/invitations/redeem. The credential
// is verified against the engine before the redemption transaction opens, so
// a wrong password consumes nothing. Activation itself happens only in the
// transaction's guarded update, which is reachable exclusively through this
// POST route.
func (h *Handler) RedeemInvitation(w http.ResponseWriter, r *http.Request) {
	// Origin gates before the limiter: cross-site requests fail closed
	// without consuming or observing limiter state.
	if !h.requireSameOrigin(w, r) {
		return
	}
	if allowed, retryAfter := h.redeemLimiter.Allow(httpx.ClientAddrFromContext(r.Context())); !allowed {
		w.Header().Set("Retry-After", formatSeconds(retryAfter))
		problem.Write(w, r, http.StatusTooManyRequests, "Too many redemption attempts. Try again later.")
		return
	}
	var body genapi.RedeemInvitationJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLoginBodyBytes) {
		return
	}
	if runes := utf8.RuneCountInString(body.Token); runes < 1 || runes > redeemTokenMaxRunes {
		problem.Write(w, r, http.StatusBadRequest, "Invalid invitation token length.")
		return
	}
	// Length bounds are measured in Unicode characters, matching the OpenAPI
	// maxLength semantics used by account creation.
	if runes := utf8.RuneCountInString(body.Username); runes < 1 || runes > 64 {
		problem.Write(w, r, http.StatusBadRequest, "Invalid username length.")
		return
	}
	if runes := utf8.RuneCountInString(body.Password); runes < 1 || runes > 128 {
		problem.Write(w, r, http.StatusBadRequest, "Invalid password length.")
		return
	}

	// Unknown tokens fail before any engine call, and the resolved username
	// comes from the invitation row, never from the request, so the request
	// username field cannot steer the credential check at another account.
	// The comparison folds case like the engine's own username matching.
	username, credentialEpoch, err := h.admin.PeekInvitation(r.Context(), auth.TokenHash(body.Token))
	if err != nil {
		h.mapStoreProblem(w, r, err, "Invitation not found.")
		return
	}
	if foldEngineUsername(username) != foldEngineUsername(body.Username) {
		problem.Write(w, r, http.StatusUnauthorized, "Credential does not match the invited account.")
		return
	}
	ok, err := h.checker.CheckCredentials(r.Context(), username, body.Password)
	if err != nil {
		h.logger.ErrorContext(r.Context(), "credential check failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusBadGateway, "Authentication service is unavailable.")
		return
	}
	if !ok {
		problem.Write(w, r, http.StatusUnauthorized, "Credential does not match the invited account.")
		return
	}

	account, err := h.admin.Redeem(r.Context(), auth.TokenHash(body.Token), credentialEpoch)
	if err != nil {
		// Unknown, expired, revoked, reused tokens, non-pending accounts and
		// rotated credentials each map to their fixed public failure without
		// consuming anything.
		h.mapStoreProblem(w, r, err, "Invitation not found.")
		return
	}
	writeJSON(w, http.StatusOK, genapi.RedeemResponse{Account: toAPIAccount(account)})
}
