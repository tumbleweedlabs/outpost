package providersync

import (
	"errors"
	"net/http"
	"testing"
)

func TestWriteStatus(t *testing.T) {
	for _, tc := range []struct {
		status    int
		deleting  bool
		temporary bool
		rejected  bool
		want      error
	}{
		{status: http.StatusPreconditionFailed, want: ErrPrecondition},
		{status: http.StatusNotFound, want: ErrPrecondition},
		{status: http.StatusNotFound, deleting: true},
		{status: http.StatusRequestTimeout, temporary: true},
		{status: http.StatusLocked, temporary: true},
		{status: http.StatusTooManyRequests, temporary: true},
		{status: http.StatusServiceUnavailable, temporary: true},
		{status: http.StatusForbidden, rejected: true},
		{status: http.StatusConflict, rejected: true},
	} {
		err := writeStatus(tc.status, tc.deleting)
		var temporary TemporaryError
		var rejected RejectedError
		switch {
		case tc.temporary && !errors.As(err, &temporary):
			t.Errorf("status %d: got %v, want a temporary error", tc.status, err)
		case tc.rejected && !errors.As(err, &rejected):
			t.Errorf("status %d: got %v, want a rejection", tc.status, err)
		case !tc.temporary && !tc.rejected && !errors.Is(err, tc.want):
			t.Errorf("status %d (deleting %v): got %v, want %v", tc.status, tc.deleting, err, tc.want)
		}
	}
}
