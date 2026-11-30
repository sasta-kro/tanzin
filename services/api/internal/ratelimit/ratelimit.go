package ratelimit

import (
	"sync"
	"time"
)

// Limiter is a per-key sliding-window rate limiter. It protects the login
// route from brute-force attempts. State is in-memory and per-process, which
// matches the single-instance local deployment; a multi-instance deployment
// would need a shared store.
type Limiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	events map[string][]time.Time
}

func New(limit int, window time.Duration) *Limiter {
	return &Limiter{
		limit:  limit,
		window: window,
		events: make(map[string][]time.Time),
	}
}

// Allow reports whether one event for key is permitted in the current window.
// When it is not, retryAfter is a conservative wait until capacity returns.
func (l *Limiter) Allow(key string) (bool, time.Duration) {
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()

	cutoff := now.Add(-l.window)
	original := l.events[key]
	kept := original[:0]
	for _, t := range original {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}

	if len(kept) >= l.limit {
		l.events[key] = kept
		retryAfter := l.window
		if len(kept) > 0 {
			if earliest := kept[0]; earliest.After(cutoff) {
				retryAfter = earliest.Add(l.window).Sub(now)
				if retryAfter <= 0 {
					retryAfter = time.Second
				}
			}
		}
		return false, retryAfter
	}

	l.events[key] = append(kept, now)
	if len(l.events) > 4096 {
		l.pruneLocked(cutoff)
	}
	return true, 0
}

func (l *Limiter) pruneLocked(cutoff time.Time) {
	for key, times := range l.events {
		kept := times[:0]
		for _, t := range times {
			if t.After(cutoff) {
				kept = append(kept, t)
			}
		}
		if len(kept) == 0 {
			delete(l.events, key)
		} else {
			l.events[key] = kept
		}
	}
}
