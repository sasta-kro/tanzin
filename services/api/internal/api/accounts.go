package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	openapi_types "github.com/oapi-codegen/runtime/types"

	genapi "tanzin/api/gen/api"
	"tanzin/api/internal/accounts"
	"tanzin/api/internal/auth"
	"tanzin/api/internal/problem"
)

// requireAdmin enforces the admin role after session resolution. Non-admin
// accounts receive one uniform 403 regardless of the target resource.
func (h *Handler) requireAdmin(w http.ResponseWriter, r *http.Request) (auth.Session, bool) {
	session, ok := h.requireSession(w, r)
	if !ok {
		return auth.Session{}, false
	}
	if session.Role != "admin" {
		problem.Write(w, r, http.StatusForbidden, "Administrator role required.")
		return auth.Session{}, false
	}
	return session, true
}

// decodeJSONBody enforces the JSON media type, bounds the body size and
// decodes the request payload. Malformed payloads fail closed with one
// uniform 400.
func decodeJSONBody(w http.ResponseWriter, r *http.Request, target any, maxBytes int64) bool {
	if !isJSONContentType(r.Header.Get("Content-Type")) {
		problem.Write(w, r, http.StatusUnsupportedMediaType, "Content-Type must be application/json.")
		return false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	if err := json.NewDecoder(r.Body).Decode(target); err != nil {
		problem.Write(w, r, http.StatusBadRequest, "Invalid request body.")
		return false
	}
	return true
}

// mapStoreProblem renders accounts.Store failures. Sentinel errors carry
// fixed public text; unexpected failures stay internal and log without
// credential or token material.
func (h *Handler) mapStoreProblem(w http.ResponseWriter, r *http.Request, err error, notFound string) bool {
	switch {
	case errors.Is(err, accounts.ErrNotFound):
		problem.Write(w, r, http.StatusNotFound, notFound)
	case errors.Is(err, accounts.ErrUsernameTaken),
		errors.Is(err, accounts.ErrAlreadyDisabled),
		errors.Is(err, accounts.ErrNotDisabled),
		errors.Is(err, accounts.ErrNotPending),
		errors.Is(err, accounts.ErrCredentialRotated),
		errors.Is(err, accounts.ErrInvitationExpired),
		errors.Is(err, accounts.ErrInvitationRevoked),
		errors.Is(err, accounts.ErrInvitationRedeemed):
		problem.Write(w, r, http.StatusConflict, err.Error())
	case errors.Is(err, accounts.ErrInvitationUnknown):
		problem.Write(w, r, http.StatusNotFound, err.Error())
	default:
		h.logger.ErrorContext(r.Context(), "account operation failed", slog.Any("error", err))
		problem.Write(w, r, http.StatusInternalServerError, "Account operation failed.")
	}
	return false
}

// ListAccounts implements GET /api/v1/admin/accounts.
func (h *Handler) ListAccounts(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	rows, err := h.admin.Accounts(r.Context())
	if err != nil {
		h.mapStoreProblem(w, r, err, "Accounts unavailable.")
		return
	}
	list := make([]genapi.Account, 0, len(rows))
	for _, row := range rows {
		list = append(list, toAPIAccount(row))
	}
	writeJSON(w, http.StatusOK, genapi.AccountList{Accounts: list})
}

// CreateAccount implements POST /api/v1/admin/accounts. The engine username
// binding is written once here and has no update path anywhere in the API.
func (h *Handler) CreateAccount(w http.ResponseWriter, r *http.Request) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	var body genapi.CreateAccountJSONRequestBody
	if !decodeJSONBody(w, r, &body, maxLoginBodyBytes) {
		return
	}
	username := trimUsername(body.Username)
	displayName := trimDisplayName(body.DisplayName)
	if err := validateUsername(username); err != nil {
		problem.Write(w, r, http.StatusBadRequest, err.Error())
		return
	}
	if runes := utf8.RuneCountInString(displayName); runes < 1 || runes > 100 {
		problem.Write(w, r, http.StatusBadRequest, "Display name must be 1 to 100 characters.")
		return
	}

	account, err := h.admin.CreateAccount(r.Context(), username, displayName)
	if err != nil {
		h.mapStoreProblem(w, r, err, "Account not created.")
		return
	}
	writeJSON(w, http.StatusCreated, toAPIAccount(account))
}

// GetAccount implements GET /api/v1/admin/accounts/{accountId}.
func (h *Handler) GetAccount(w http.ResponseWriter, r *http.Request, accountId genapi.AccountId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	account, err := h.admin.Account(r.Context(), uuid.UUID(accountId).String())
	if err != nil {
		h.mapStoreProblem(w, r, err, "Account not found.")
		return
	}
	writeJSON(w, http.StatusOK, toAPIAccount(account))
}

// DisableAccount implements POST /api/v1/admin/accounts/{accountId}/disable.
// Disablement revokes sessions, open invitations and in-flight logins in one
// transaction.
func (h *Handler) DisableAccount(w http.ResponseWriter, r *http.Request, accountId genapi.AccountId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	account, err := h.admin.Disable(r.Context(), uuid.UUID(accountId).String())
	if err != nil {
		h.mapStoreProblem(w, r, err, "Account not found.")
		return
	}
	writeJSON(w, http.StatusOK, toAPIAccount(account))
}

// EnableAccount implements POST /api/v1/admin/accounts/{accountId}/enable.
// Reenablement restores login access only; sessions stay revoked.
func (h *Handler) EnableAccount(w http.ResponseWriter, r *http.Request, accountId genapi.AccountId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	account, err := h.admin.Enable(r.Context(), uuid.UUID(accountId).String())
	if err != nil {
		h.mapStoreProblem(w, r, err, "Account not found.")
		return
	}
	writeJSON(w, http.StatusOK, toAPIAccount(account))
}

// RotateAccountCredential implements POST
// /api/v1/admin/accounts/{accountId}/credential-rotation. The operator
// changes the password through the engine's private management interface and
// then records the change here.
func (h *Handler) RotateAccountCredential(w http.ResponseWriter, r *http.Request, accountId genapi.AccountId) {
	if _, ok := h.requireAdmin(w, r); !ok {
		return
	}
	if !h.requireSameOrigin(w, r) {
		return
	}
	account, err := h.admin.RotateCredential(r.Context(), uuid.UUID(accountId).String())
	if err != nil {
		h.mapStoreProblem(w, r, err, "Account not found.")
		return
	}
	writeJSON(w, http.StatusOK, toAPIAccount(account))
}

func toAPIAccount(account accounts.Account) genapi.Account {
	return genapi.Account{
		Id:          openapi_types.UUID(uuid.MustParse(account.ID)),
		Username:    account.NavidromeUsername,
		DisplayName: account.DisplayName,
		Role:        genapi.AccountRole(account.Role),
		Status:      genapi.AccountStatus(account.Status),
		CreatedAt:   account.CreatedAt,
	}
}

// foldEngineUsername follows the engine's SQLite NOCASE comparison.
func foldEngineUsername(username string) string {
	return strings.Map(func(letter rune) rune {
		if 'A' <= letter && letter <= 'Z' {
			return letter + ('a' - 'A')
		}
		return letter
	}, username)
}

// trimUsername removes surrounding whitespace from an input username.
func trimUsername(raw string) string {
	return strings.TrimSpace(raw)
}

// trimDisplayName normalizes the display name field the same way.
func trimDisplayName(raw string) string {
	return strings.TrimSpace(raw)
}

// validateUsername enforces the engine identity shape: 1 to 64 printable,
// non-control characters. Control characters would make the binding ambiguous
// in logs and in the engine's own records.
func validateUsername(username string) error {
	runes := utf8.RuneCountInString(username)
	if runes < 1 || runes > 64 {
		return errors.New("Username must be 1 to 64 characters.")
	}
	for _, r := range username {
		if unicode.IsControl(r) {
			return errors.New("Username must not contain control characters.")
		}
	}
	return nil
}
