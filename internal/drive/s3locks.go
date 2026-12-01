package drive

import (
	"context"
	"sync"
)

// s3KeyLocks serializes this process's writes to one S3 object key when the
// provider has no conditional writes. Holding the lock across the HeadObject
// compare and the unconditional write keeps two Outpost writes from both
// passing the compare. It cannot see writers outside this process.
type s3KeyLocks struct {
	mu   sync.Mutex
	held map[string]*s3KeyLock
	// onWait runs when a writer finds the key held and starts waiting. Tests
	// use it to observe contention without sleeping.
	onWait func(key string)
}

type s3KeyLock struct {
	slot chan struct{}
	refs int
}

func (l *s3KeyLocks) lock(ctx context.Context, key string) (func(), error) {
	l.mu.Lock()
	if l.held == nil {
		l.held = make(map[string]*s3KeyLock)
	}
	entry := l.held[key]
	if entry == nil {
		entry = &s3KeyLock{slot: make(chan struct{}, 1)}
		l.held[key] = entry
	}
	entry.refs++
	onWait := l.onWait
	l.mu.Unlock()

	select {
	case entry.slot <- struct{}{}:
	default:
		if onWait != nil {
			onWait(key)
		}
		select {
		case entry.slot <- struct{}{}:
		case <-ctx.Done():
			l.release(key, entry, false)
			return nil, ctx.Err()
		}
	}
	var once sync.Once
	return func() { once.Do(func() { l.release(key, entry, true) }) }, nil
}

func (l *s3KeyLocks) release(key string, entry *s3KeyLock, held bool) {
	if held {
		<-entry.slot
	}
	l.mu.Lock()
	entry.refs--
	if entry.refs == 0 {
		delete(l.held, key)
	}
	l.mu.Unlock()
}
