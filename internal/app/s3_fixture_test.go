package app_test

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

type fakeS3Server = fakes3.Server

func newFakeS3Server(t *testing.T, accessKey, secretKey, region string, buckets ...string) *fakeS3Server {
	t.Helper()
	return fakes3.New(t, accessKey, secretKey, region, buckets...)
}
