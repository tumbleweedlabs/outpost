package version

import "testing"

func TestDefaultClientProtocolPolicies(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		got  ClientProtocolPolicy
		want ClientProtocolPolicy
	}{
		{
			name: "mobile",
			got:  DefaultMobileProtocolPolicy(),
			want: ClientProtocolPolicy{
				Current: MobileProtocolRevision,
				Min:     MinMobileProtocolRevision,
				Warn:    WarnMobileProtocolRevision,
			},
		},
		{
			name: "drive",
			got:  DefaultDriveProtocolPolicy(),
			want: ClientProtocolPolicy{
				Current: DriveProtocolRevision,
				Min:     MinDriveProtocolRevision,
				Warn:    WarnDriveProtocolRevision,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.got != tc.want {
				t.Fatalf("default policy = %+v, want %+v", tc.got, tc.want)
			}
			if tc.got.Min < 1 || tc.got.Min > tc.got.Warn || tc.got.Warn > tc.got.Current {
				t.Fatalf("default policy %+v violates 1 <= Min <= Warn <= Current", tc.got)
			}
			if norm := tc.got.Normalize(tc.got); norm != tc.got {
				t.Fatalf("default policy Normalize(self) = %+v, want %+v", norm, tc.got)
			}
		})
	}
}

func TestClientProtocolPolicyNormalize(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		in       ClientProtocolPolicy
		fallback ClientProtocolPolicy
		want     ClientProtocolPolicy
	}{
		{
			name:     "zero values fall back to mobile defaults",
			in:       ClientProtocolPolicy{},
			fallback: DefaultMobileProtocolPolicy(),
			want:     DefaultMobileProtocolPolicy(),
		},
		{
			name:     "zero values fall back to custom fallback",
			in:       ClientProtocolPolicy{},
			fallback: ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3},
			want:     ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3},
		},
		{
			name:     "negative values fall back to fallback",
			in:       ClientProtocolPolicy{Current: -5, Min: -2, Warn: -1},
			fallback: ClientProtocolPolicy{Current: 5, Min: 2, Warn: 4},
			want:     ClientProtocolPolicy{Current: 5, Min: 2, Warn: 4},
		},
		{
			name:     "partial non-positive fields fill independently from fallback",
			in:       ClientProtocolPolicy{Current: 6, Min: 0, Warn: -1},
			fallback: ClientProtocolPolicy{Current: 2, Min: 3, Warn: 4},
			want:     ClientProtocolPolicy{Current: 6, Min: 3, Warn: 4},
		},
		{
			name:     "zero fallback still clamps to minimum of 1",
			in:       ClientProtocolPolicy{},
			fallback: ClientProtocolPolicy{},
			want:     ClientProtocolPolicy{Current: 1, Min: 1, Warn: 1},
		},
		{
			name:     "negative fallback still clamps to minimum of 1",
			in:       ClientProtocolPolicy{Current: -1, Min: -2, Warn: -3},
			fallback: ClientProtocolPolicy{Current: -4, Min: -5, Warn: -6},
			want:     ClientProtocolPolicy{Current: 1, Min: 1, Warn: 1},
		},
		{
			name:     "non-monotonic fallback is clamped to invariant",
			in:       ClientProtocolPolicy{},
			fallback: ClientProtocolPolicy{Current: 2, Min: 5, Warn: 1},
			want:     ClientProtocolPolicy{Current: 2, Min: 2, Warn: 2},
		},
		{
			name:     "min exceeding current clamps down to current",
			in:       ClientProtocolPolicy{Current: 2, Min: 5, Warn: 3},
			fallback: DefaultMobileProtocolPolicy(),
			want:     ClientProtocolPolicy{Current: 2, Min: 2, Warn: 2},
		},
		{
			name:     "warn below min clamps up to min",
			in:       ClientProtocolPolicy{Current: 4, Min: 3, Warn: 1},
			fallback: DefaultMobileProtocolPolicy(),
			want:     ClientProtocolPolicy{Current: 4, Min: 3, Warn: 3},
		},
		{
			name:     "warn above current clamps down to current",
			in:       ClientProtocolPolicy{Current: 4, Min: 2, Warn: 9},
			fallback: DefaultMobileProtocolPolicy(),
			want:     ClientProtocolPolicy{Current: 4, Min: 2, Warn: 4},
		},
		{
			name:     "valid monotonic policy preserved",
			in:       ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3},
			fallback: DefaultMobileProtocolPolicy(),
			want:     ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := tc.in.Normalize(tc.fallback)
			if got != tc.want {
				t.Fatalf("(%+v).Normalize(%+v) = %+v, want %+v", tc.in, tc.fallback, got, tc.want)
			}
			if got.Min < 1 || got.Min > got.Warn || got.Warn > got.Current {
				t.Fatalf("normalized policy %+v violates 1 <= Min <= Warn <= Current", got)
			}
		})
	}
}
