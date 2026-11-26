package web

import "io/fs"

// DistFS returns the embedded static SPA filesystem.
func DistFS() fs.FS {
	dist, err := fs.Sub(embeddedDist, distDir)
	if err != nil {
		panic("web: missing embedded SPA: " + err.Error())
	}
	return dist
}
