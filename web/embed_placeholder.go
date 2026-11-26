//go:build !webui

package web

import "embed"

const distDir = "dist"

//go:embed all:dist
var embeddedDist embed.FS
