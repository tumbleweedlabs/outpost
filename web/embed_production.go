//go:build webui

package web

import "embed"

const distDir = "build"

//go:embed build
var embeddedDist embed.FS
