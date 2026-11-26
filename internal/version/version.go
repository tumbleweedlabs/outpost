package version

// Version metadata for the Outpost Instance.
// ServerVersion may be overridden at build time via -ldflags.
var (
	ServerVersion       = "0.0.0-dev"
	APIVersion          = "1"
	MinClientAPIVersion = "1"
)
