package tasks

import (
	"errors"
	"strings"
)

const (
	// orderAlphabet is base-62 in strict ASCII byte order ('0' < '9' < 'A' < 'Z' < 'a' < 'z')
	// so SQLite BINARY ORDER BY matches key order directly.
	orderAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	orderBase     = len(orderAlphabet) // 62
	orderMid      = orderBase / 2      // 31 -> 'V'

	// MaxOrderKeyLength is the soft threshold beyond which a move rebalances a
	// Column or Subtask list to keep keys short.
	MaxOrderKeyLength = 64
)

// ErrInvalidOrderBounds is returned when KeyBetween receives malformed keys or prev >= next.
var ErrInvalidOrderBounds = errors.New("tasks: invalid order key bounds")

func digitOf(b byte) int {
	switch {
	case b >= '0' && b <= '9':
		return int(b - '0')
	case b >= 'A' && b <= 'Z':
		return int(b-'A') + 10
	case b >= 'a' && b <= 'z':
		return int(b-'a') + 36
	default:
		return -1
	}
}

// IsValidOrderKey reports whether k is a non-empty canonical base-62 order key
// (characters from orderAlphabet, never ending with '0').
func IsValidOrderKey(k string) bool {
	if len(k) == 0 || k[len(k)-1] == '0' {
		return false
	}
	for i := 0; i < len(k); i++ {
		if digitOf(k[i]) < 0 {
			return false
		}
	}
	return true
}

// NeedsRebalance reports whether k has grown long enough that rebalancing is advised.
func NeedsRebalance(k string) bool {
	return len(k) > MaxOrderKeyLength
}

// KeyBetween returns a canonical order key strictly between prev and next.
// An empty prev represents the lower bound (start of list); an empty next
// represents the upper bound (end of list).
func KeyBetween(prev, next string) (string, error) {
	if prev != "" && !IsValidOrderKey(prev) {
		return "", ErrInvalidOrderBounds
	}
	if next != "" && !IsValidOrderKey(next) {
		return "", ErrInvalidOrderBounds
	}
	if prev != "" && next != "" && prev >= next {
		return "", ErrInvalidOrderBounds
	}

	if prev == "" && next == "" {
		return string(orderAlphabet[orderMid]), nil
	}

	var b strings.Builder

	// Upper-unbounded: find first digit < 61 and bisect toward 62.
	if next == "" {
		for i := 0; ; i++ {
			da := 0
			if i < len(prev) {
				da = digitOf(prev[i])
			}
			if da < orderBase-1 {
				b.WriteByte(orderAlphabet[(da+orderBase)/2])
				return b.String(), nil
			}
			b.WriteByte(orderAlphabet[orderBase-1])
		}
	}

	// General bounded case (also handles prev == "", where every digit of prev is 0).
	for i := 0; ; i++ {
		da := 0
		if i < len(prev) {
			da = digitOf(prev[i])
		}
		db := 0
		if i < len(next) {
			db = digitOf(next[i])
		}
		if da == db {
			b.WriteByte(orderAlphabet[da])
			continue
		}
		if db-da > 1 {
			b.WriteByte(orderAlphabet[(da+db)/2])
			return b.String(), nil
		}
		// db - da == 1: emit da (now guaranteed < next for any non-empty suffix)
		// and find a suffix strictly greater than prev[i+1:].
		b.WriteByte(orderAlphabet[da])
		for j := i + 1; ; j++ {
			dj := 0
			if j < len(prev) {
				dj = digitOf(prev[j])
			}
			if dj < orderBase-1 {
				b.WriteByte(orderAlphabet[(dj+orderBase)/2])
				return b.String(), nil
			}
			b.WriteByte(orderAlphabet[orderBase-1])
		}
	}
}

// InitialKeys returns n evenly spaced, strictly increasing canonical order keys.
// For n == 4 (the default Board Columns), it produces ["C", "P", "b", "o"],
// matching the migration backfill.
func InitialKeys(n int) []string {
	if n <= 0 {
		return nil
	}
	out := make([]string, n)
	if n <= orderBase-2 {
		denom := n + 1
		for i := 0; i < n; i++ {
			idx := ((i+1)*orderBase + denom/2) / denom
			if idx < 1 {
				idx = 1
			}
			if idx >= orderBase {
				idx = orderBase - 1
			}
			out[i] = string(orderAlphabet[idx])
		}
		return out
	}

	// Pick smallest width w so 62^w >= n + 1, then emit stripped w-digit base-62 keys.
	width := 2
	pow := uint64(orderBase * orderBase)
	for pow < uint64(n+1) {
		width++
		pow *= uint64(orderBase)
	}
	buf := make([]byte, width)
	denom := uint64(n + 1)
	for i := 0; i < n; i++ {
		val := (uint64(i+1) * pow) / denom
		for pos := width - 1; pos >= 0; pos-- {
			buf[pos] = orderAlphabet[val%uint64(orderBase)]
			val /= uint64(orderBase)
		}
		end := width
		for end > 1 && buf[end-1] == '0' {
			end--
		}
		out[i] = string(buf[:end])
	}
	return out
}
