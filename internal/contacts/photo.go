package contacts

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"strings"

	_ "golang.org/x/image/webp"
)

// PhotoURL returns the same-origin URL for a Contact's embedded photo at the
// given version, or empty string when the Contact has no embedded photo.
func PhotoURL(id string, version int64) string {
	if id == "" || version <= 0 {
		return ""
	}
	return fmt.Sprintf("/api/v1/contacts/%s/photo?v=%d", id, version)
}

const (
	maxPhotoBytes      = 1 << 20
	maxCropSide        = 512
	maxNativePhotoSide = 4096
)

var ErrInvalidPhoto = errors.New("Choose a valid square JPEG or PNG crop up to 512 pixels per side and 1 MiB")

// ValidatePhotoCrop checks a cropped photo: a square JPEG or PNG of at most
// 512 pixels per side and 1 MiB that decodes as the format mediaType names.
// Contact photos and User profile photos share these limits.
func ValidatePhotoCrop(mediaType string, data []byte) error {
	if len(data) == 0 || len(data) > maxPhotoBytes || (mediaType != "image/jpeg" && mediaType != "image/png") {
		return ErrInvalidPhoto
	}
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || mediaType != "image/"+format || cfg.Width != cfg.Height || cfg.Width < 1 || cfg.Width > maxCropSide {
		return ErrInvalidPhoto
	}
	if _, _, err := image.Decode(bytes.NewReader(data)); err != nil {
		return ErrInvalidPhoto
	}
	return nil
}

// photoProperty converts the validated editor crop to the card's native format.
func photoProperty(photo, version string) (string, error) {
	mediaType, data := photoDataURI(photo)
	if err := ValidatePhotoCrop(mediaType, data); err != nil {
		return "", err
	}
	payload := base64.StdEncoding.EncodeToString(data)
	if version == "3.0" {
		return "PHOTO;ENCODING=b;TYPE=" + strings.ToUpper(strings.TrimPrefix(mediaType, "image/")) + ":" + payload, nil
	}
	return "PHOTO:data:" + mediaType + ";base64," + payload, nil
}

func photoDataURI(value string) (string, []byte) {
	head, payload, ok := strings.Cut(value, ",")
	if !ok {
		return "", nil
	}
	mediaType, ok := strings.CutPrefix(strings.ToLower(head), "data:image/")
	if !ok {
		return "", nil
	}
	format, ok := strings.CutSuffix(mediaType, ";base64")
	if !ok {
		return "", nil
	}
	return "image/" + format, decodePhoto(payload)
}

func decodePhoto(value string) []byte {
	value = strings.Map(func(r rune) rune {
		switch r {
		case ' ', '\t', '\r', '\n':
			return -1
		}
		return r
	}, value)
	if len(value) > base64.StdEncoding.EncodedLen(maxPhotoBytes) {
		return nil
	}
	data, err := base64.StdEncoding.DecodeString(value)
	if err != nil && !strings.ContainsRune(value, '=') {
		data, err = base64.RawStdEncoding.DecodeString(value)
	}
	if err != nil || len(data) > maxPhotoBytes {
		return nil
	}
	return data
}

// HasPhoto also recognizes URI-only and unsupported originals so the editor
// can explicitly replace or remove them.
func HasPhoto(card string) bool {
	for _, line := range physicalLines(card) {
		if _, _, kind, _ := property(line); kind == "PHOTO" {
			return true
		}
	}
	return false
}

// EmbeddedPhoto serves supported inline raster images from native cards.
// External URIs remain in the canonical card and never trigger a request.
func EmbeddedPhoto(card string) ([]byte, string) {
	for _, line := range physicalLines(card) {
		head, _, kind, value := property(line)
		if kind != "PHOTO" {
			continue
		}
		declared, data := photoDataURI(value)
		for _, parameter := range splitParameters(head)[1:] {
			name, encoding, _ := strings.Cut(parameter, "=")
			encoding = strings.Trim(encoding, `"`)
			if strings.EqualFold(name, "ENCODING") &&
				(strings.EqualFold(encoding, "b") || strings.EqualFold(encoding, "base64")) {
				data = decodePhoto(value)
				break
			}
		}
		cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
		// Other features register additional formats with the image package.
		switch format {
		case "gif", "jpeg", "png", "webp":
		default:
			continue
		}
		mediaType := "image/" + format
		if err == nil && (declared == "" || mediaType == declared) &&
			cfg.Width > 0 && cfg.Height > 0 && cfg.Width <= maxNativePhotoSide && cfg.Height <= maxNativePhotoSide {
			return data, mediaType
		}
	}
	return nil, ""
}

// AddsPhoto reports whether after, a new version of the card before (empty
// for a new card), carries a photo before does not. An embedded photo
// compares by its image bytes, so the same photo refolded or in the other
// vCard version is no change. Removing a photo is not adding one.
func AddsPhoto(before, after string) bool {
	kept := map[string]bool{}
	for _, photo := range photoKeys(before) {
		kept[photo] = true
	}
	for _, photo := range photoKeys(after) {
		if !kept[photo] {
			return true
		}
	}
	return false
}

func photoKeys(card string) []string {
	var keys []string
	for _, line := range physicalLines(card) {
		head, _, kind, value := property(line)
		if kind != "PHOTO" {
			continue
		}
		_, data := photoDataURI(value)
		for _, parameter := range splitParameters(head)[1:] {
			name, encoding, _ := strings.Cut(parameter, "=")
			encoding = strings.Trim(encoding, `"`)
			if strings.EqualFold(name, "ENCODING") &&
				(strings.EqualFold(encoding, "b") || strings.EqualFold(encoding, "base64")) {
				data = decodePhoto(value)
			}
		}
		if data == nil {
			keys = append(keys, "uri:"+strings.Join(strings.Fields(value), ""))
			continue
		}
		keys = append(keys, "data:"+string(data))
	}
	return keys
}
