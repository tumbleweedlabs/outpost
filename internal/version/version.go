package version

// Version metadata for the Outpost Instance.
// ServerVersion may be overridden at build time via -ldflags.
var (
	ServerVersion       = "0.0.0-dev"
	APIVersion          = "1"
	MinClientAPIVersion = "1"
)

const (
	// MobileProtocolRevision is the current integer mobile protocol revision
	// implemented by this Instance (ADR-0037).
	MobileProtocolRevision = 1
	// MinMobileProtocolRevision is the lowest mobile protocol revision this
	// Instance still accepts before refusing with app_too_old.
	MinMobileProtocolRevision = 1
	// WarnMobileProtocolRevision is the warn-below revision advertised so the
	// mobile app can show an "update soon" notice one release ahead.
	WarnMobileProtocolRevision = 1

	// DriveProtocolRevision is the current integer Outpost Drive protocol
	// revision implemented by this Instance (ADR-0039, parallel to ADR-0037).
	DriveProtocolRevision = 1
	// MinDriveProtocolRevision is the lowest Outpost Drive protocol revision
	// this Instance still accepts before refusing with app_too_old.
	MinDriveProtocolRevision = 1
	// WarnDriveProtocolRevision is the warn-below revision advertised so
	// Outpost Drive clients can show an "update soon" notice one release ahead.
	WarnDriveProtocolRevision = 1
)

// ClientProtocolPolicy groups the server's current, minimum accepted, and
// warn-below protocol revisions for a first-party client track so tests can
// inject custom policies without mutating process globals.
type ClientProtocolPolicy struct {
	Current int
	Min     int
	Warn    int
}

// Normalize fills non-positive fields from fallback and enforces the monotonic
// invariant 1 <= Min <= Warn <= Current.
func (p ClientProtocolPolicy) Normalize(fallback ClientProtocolPolicy) ClientProtocolPolicy {
	if p.Current <= 0 {
		p.Current = fallback.Current
	}
	if p.Current < 1 {
		p.Current = 1
	}
	if p.Min <= 0 {
		p.Min = fallback.Min
	}
	if p.Min < 1 {
		p.Min = 1
	}
	if p.Min > p.Current {
		p.Min = p.Current
	}
	if p.Warn <= 0 {
		p.Warn = fallback.Warn
	}
	if p.Warn < p.Min {
		p.Warn = p.Min
	}
	if p.Warn > p.Current {
		p.Warn = p.Current
	}
	return p
}

// DefaultMobileProtocolPolicy returns the compiled-in mobile protocol policy.
func DefaultMobileProtocolPolicy() ClientProtocolPolicy {
	return ClientProtocolPolicy{
		Current: MobileProtocolRevision,
		Min:     MinMobileProtocolRevision,
		Warn:    WarnMobileProtocolRevision,
	}
}

// DefaultDriveProtocolPolicy returns the compiled-in Outpost Drive protocol policy.
func DefaultDriveProtocolPolicy() ClientProtocolPolicy {
	return ClientProtocolPolicy{
		Current: DriveProtocolRevision,
		Min:     MinDriveProtocolRevision,
		Warn:    WarnDriveProtocolRevision,
	}
}
