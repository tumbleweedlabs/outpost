package mailhtml

import (
	"net/url"
	"regexp"
	"strings"
)

// rasterDataURL matches the only data: URLs an image may keep: a base64
// raster image. SVG and every other media type are dropped, because an SVG
// document can carry script and remote references of its own.
var rasterDataURL = regexp.MustCompile(`^data:image/(png|jpeg|jpg|gif|webp|avif|bmp)(;[a-z0-9=._-]+)*;base64,([A-Za-z0-9+/=\s]*)$`)

// linkURL returns the href a link may keep and whether it opens outside the
// message. Only http, https, mailto and tel survive, re-serialized so the
// browser parses exactly what was checked. A bare fragment stays as an
// in-message jump.
func linkURL(raw string) (href string, external bool, ok bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", false, false
	}
	if strings.HasPrefix(s, "#") {
		u, err := url.Parse(s)
		if err != nil || u.Scheme != "" || u.Host != "" || u.Path != "" {
			return "", false, false
		}
		return "#" + u.EscapedFragment(), false, true
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", false, false
	}
	switch u.Scheme {
	case "http", "https":
		if u.Host == "" || u.User != nil {
			return "", false, false
		}
	case "mailto", "tel":
		if u.Opaque == "" && u.Path == "" {
			return "", false, false
		}
	default:
		return "", false, false
	}
	return u.String(), true, true
}

// imageKind says where an image reference points.
type imageKind int

const (
	imageDropped imageKind = iota
	imageInline
	imageData
	imageRemote
)

// classifyImage sorts an image reference into a cid: part of this message, a
// raster data: URL, a remote http(s) URL, or something to drop. For cid: it
// returns the decoded Content-ID; for data: the normalized URL; for remote
// the absolute URL.
func classifyImage(raw string) (imageKind, string) {
	s := strings.TrimSpace(raw)
	lower := strings.ToLower(s)
	switch {
	case strings.HasPrefix(lower, "cid:"):
		id, err := url.PathUnescape(s[len("cid:"):])
		if err != nil {
			id = s[len("cid:"):]
		}
		id = strings.TrimSpace(id)
		id = strings.TrimSuffix(strings.TrimPrefix(id, "<"), ">")
		if id == "" {
			return imageDropped, ""
		}
		return imageInline, id
	case strings.HasPrefix(lower, "data:"):
		m := rasterDataURL.FindStringSubmatch(lower)
		if m == nil {
			return imageDropped, ""
		}
		payload := s[len(s)-len(m[3]):]
		payload = strings.Join(strings.Fields(payload), "")
		mediaType := m[1]
		if mediaType == "jpg" {
			mediaType = "jpeg"
		}
		return imageData, "data:image/" + mediaType + ";base64," + payload
	case strings.HasPrefix(lower, "//"):
		s = "https:" + s
		fallthrough
	case strings.HasPrefix(lower, "http:"), strings.HasPrefix(lower, "https:"):
		u, err := url.Parse(s)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
			return imageDropped, ""
		}
		return imageRemote, u.String()
	default:
		return imageDropped, ""
	}
}
