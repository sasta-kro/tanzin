package media

import "sync"

// ConversionLimiter bounds the number of live conversions Tanzin starts
// against the music engine. The pinned engine applies no concurrency bound of
// its own, so the service-level limit is the only capacity guard: it starts
// conservatively (two live conversions) and fails fast with a retryable busy
// outcome instead of queueing or degrading other sessions.
//
// A slot is held for the whole proxied stream and released when the handler
// returns, which covers completion, upstream errors and client cancellation
// alike. The engine may keep finishing an abandoned conversion into its cache
// after Tanzin releases the slot (observed default behavior); that work is
// time-bounded by the source length and warms the cache for the next request.
type ConversionLimiter struct {
	mu     sync.Mutex
	active int
	limit  int
}

func NewConversionLimiter(limit int) *ConversionLimiter {
	if limit < 1 {
		limit = 1
	}
	return &ConversionLimiter{limit: limit}
}

// TryAcquire reports whether a conversion may start. It never waits: a full
// limiter surfaces immediately as a busy outcome.
func (l *ConversionLimiter) TryAcquire() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.active >= l.limit {
		return false
	}
	l.active++
	return true
}

// Release returns one slot. Safe to defer after a successful TryAcquire.
func (l *ConversionLimiter) Release() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.active > 0 {
		l.active--
	}
}

// Active reports the number of held slots.
func (l *ConversionLimiter) Active() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.active
}

// Limit reports the configured bound.
func (l *ConversionLimiter) Limit() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.limit
}
