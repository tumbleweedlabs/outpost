package drive

import (
	"bytes"
	"encoding/binary"
	"image"
	"io"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/cabbagekobe/tunetag/flac"
	"github.com/cabbagekobe/tunetag/id3v1"
	"github.com/cabbagekobe/tunetag/id3v2"
	"github.com/cabbagekobe/tunetag/ogg"
)

const (
	maxAudioTagBytes  = 2 << 20
	maxCoverArtBytes  = 512 << 10
	maxTagTextBytes   = 1024
	audioTagReadAhead = 32 << 10
)

type AudioPreviewMetadata struct {
	Title    string         `json:"title,omitempty"`
	Artist   string         `json:"artist,omitempty"`
	Album    string         `json:"album,omitempty"`
	CoverArt *AudioCoverArt `json:"cover_art,omitempty"`
}

type AudioCoverArt struct {
	MediaType string `json:"media_type" enum:"image/jpeg,image/png,image/gif"`
	Data      []byte `json:"data" doc:"Base64-encoded embedded raster artwork, up to 512 KiB."`
}

// Tag inspection runs only for /metadata. A malformed or oversized tag
// cannot disable streaming or force a full download just to inspect a file.
func inspectAudioTags(mediaType string, head []byte, content io.ReaderAt, size int64) *AudioPreviewMetadata {
	r := &audioTagReader{content: content, head: head, size: size, remaining: maxAudioTagBytes - int64(len(head))}
	var tags AudioPreviewMetadata
	switch mediaType {
	case "audio/mpeg", "audio/aac":
		tags = readID3v2(r, int64(lenID3v2(head)))
		if tags == (AudioPreviewMetadata{}) {
			if legacy, err := id3v1.Read(io.NewSectionReader(r, 0, size)); err == nil {
				tags = AudioPreviewMetadata{Title: legacy.Title, Artist: legacy.Artist, Album: legacy.Album}
			}
		}
	case "audio/flac":
		tags = readFLACTags(r, size)
	case "audio/ogg":
		if file, err := ogg.Read(io.NewSectionReader(r, 0, min(size, maxAudioTagBytes))); err == nil {
			tags = AudioPreviewMetadata{Title: file.Title(), Artist: file.Artist(), Album: file.Album()}
			for _, picture := range file.Pictures() {
				if tags.setCover(picture.Data) {
					break
				}
			}
		}
	case "audio/wav":
		tags = readWAVTags(r, size)
	case "audio/mp4":
		tags = readMP4AudioTags(r, size)
	}
	tags.Title = cleanAudioTag(tags.Title)
	tags.Artist = cleanAudioTag(tags.Artist)
	tags.Album = cleanAudioTag(tags.Album)
	if tags == (AudioPreviewMetadata{}) {
		return nil
	}
	return &tags
}

// Audio tag readers make many small reads. Reuse the sniff buffer and
// coalesce nearby reads without scanning past audio data or buffering a file.
type audioTagReader struct {
	content   io.ReaderAt
	head      []byte
	size      int64
	remaining int64
	offset    int64
	window    []byte
}

func (r *audioTagReader) ReadAt(p []byte, offset int64) (int, error) {
	switch {
	case len(p) == 0:
		return 0, nil
	case offset < 0 || offset >= r.size:
		return 0, io.EOF
	case offset < int64(len(r.head)) && int64(len(p)) <= int64(len(r.head))-offset:
		return copy(p, r.head[offset:]), nil
	case offset >= r.offset && int64(len(p)) <= int64(len(r.window))-(offset-r.offset):
		return copy(p, r.window[offset-r.offset:]), nil
	}
	size := min(max(int64(len(p)), audioTagReadAhead), r.size-offset, r.remaining)
	if size <= 0 {
		return 0, io.EOF
	}
	r.remaining -= size
	window := make([]byte, size)
	read, err := r.content.ReadAt(window, offset)
	if err != nil && err != io.EOF {
		return 0, err
	}
	r.window, r.offset = window[:read], offset
	n := copy(p, r.window)
	if n < len(p) {
		return n, io.EOF
	}
	return n, nil
}

func lenID3v2(head []byte) int {
	if len(head) < 10 || string(head[:3]) != "ID3" {
		return 0
	}
	size := 0
	for _, b := range head[6:10] {
		if b&0x80 != 0 {
			return 0
		}
		size = size<<7 | int(b)
	}
	return 10 + size
}

func readID3v2(r io.ReaderAt, length int64) AudioPreviewMetadata {
	if length < 10 || length > maxAudioTagBytes {
		return AudioPreviewMetadata{}
	}
	tag, err := id3v2.Read(io.NewSectionReader(r, 0, length))
	if err != nil {
		return AudioPreviewMetadata{}
	}
	tags := AudioPreviewMetadata{Title: tag.Title(), Artist: tag.Artist(), Album: tag.Album()}
	for _, picture := range tag.PictureFrames() {
		if tags.setCover(picture.Data) && picture.PictureType == 3 { // front cover
			break
		}
	}
	return tags
}

func readFLACTags(r io.ReaderAt, size int64) (tags AudioPreviewMetadata) {
	var header [4]byte
	for start, count := int64(4), 0; start <= size-4 && count < 64; count++ {
		if _, err := r.ReadAt(header[:], start); err != nil {
			break
		}
		length := int64(header[1])<<16 | int64(header[2])<<8 | int64(header[3])
		if length > size-start-4 {
			break
		}
		kind := header[0] & 0x7f
		if (kind == 4 || kind == 6) && length <= maxAudioTagBytes {
			body := make([]byte, length)
			if _, err := r.ReadAt(body, start+4); err != nil {
				break
			}
			if kind == 4 { // Vorbis comments
				if comment, err := flac.ParseVorbisComment(body); err == nil {
					tags.Title, tags.Artist, tags.Album = comment.First("TITLE"), comment.First("ARTIST"), comment.First("ALBUM")
				}
			} else if picture, err := flac.ParsePicture(body); err == nil && tags.CoverArt == nil {
				tags.setCover(picture.Data)
			}
		}
		if header[0]&0x80 != 0 { // last metadata block
			break
		}
		start += 4 + length
	}
	return tags
}

func readWAVTags(r io.ReaderAt, size int64) (tags AudioPreviewMetadata) {
	var header [8]byte
	for start, count := int64(12), 0; start <= size-8 && count < 32; count++ {
		if _, err := r.ReadAt(header[:], start); err != nil {
			break
		}
		length := int64(binary.LittleEndian.Uint32(header[4:]))
		if length > size-start-8 {
			break
		}
		kind := string(header[:4])
		if (kind == "LIST" || kind == "id3 " || kind == "ID3 ") && length <= maxAudioTagBytes {
			body := make([]byte, length)
			if _, err := r.ReadAt(body, start+8); err != nil {
				break
			}
			if kind == "LIST" {
				if bytes.HasPrefix(body, []byte("INFO")) {
					tags = readWAVInfo(body[4:])
				}
			} else if tagLength := lenID3v2(body); tagLength <= len(body) {
				embedded := readID3v2(bytes.NewReader(body), int64(tagLength))
				if embedded != (AudioPreviewMetadata{}) {
					return embedded
				}
			}
		}
		end := start + 8 + length
		if end == size {
			break
		}
		start = end + length%2 // RIFF aligns chunks to even offsets.
	}
	return tags
}

func readWAVInfo(data []byte) (tags AudioPreviewMetadata) {
	for len(data) >= 8 {
		size := int64(binary.LittleEndian.Uint32(data[4:8]))
		if size > int64(len(data)-8) {
			break
		}
		value := data[8 : 8+min(size, maxTagTextBytes)]
		switch string(data[:4]) {
		case "INAM":
			tags.Title = string(value)
		case "IART":
			tags.Artist = string(value)
		case "IPRD":
			tags.Album = string(value)
		}
		data = data[min(int64(len(data)), 8+size+size%2):]
	}
	return tags
}

// MP4 audio tags are iTunes-style ilst atoms. Walk only the containing
// boxes, skipping media bytes even when the moov box is at the end.
func readMP4AudioTags(r io.ReaderAt, size int64) (tags AudioPreviewMetadata) {
	start, end := int64(0), size
	for _, name := range []string{"moov", "udta", "meta", "ilst"} {
		start, end = findMP4Box(r, start, end, name)
		if start == end {
			return tags
		}
		if name == "meta" {
			start += 4 // full-box version and flags
		}
	}
	if end-start > maxAudioTagBytes {
		return tags
	}
	list := make([]byte, end-start)
	if _, err := r.ReadAt(list, start); err != nil {
		return tags
	}
	reader := bytes.NewReader(list)
	for start = 0; start < int64(len(list)); {
		name, payload, end := readMP4Box(reader, start, int64(len(list)))
		if end == 0 {
			break
		}
		if data, dataEnd := findMP4Box(reader, payload, end, "data"); data+8 <= dataEnd {
			// Skip data type and locale. Detect artwork from its own bytes.
			value := list[data+8 : dataEnd]
			switch name {
			case "\xa9nam":
				tags.Title = string(value[:min(len(value), maxTagTextBytes)])
			case "\xa9ART", "aART":
				if tags.Artist == "" || name == "\xa9ART" {
					tags.Artist = string(value[:min(len(value), maxTagTextBytes)])
				}
			case "\xa9alb":
				tags.Album = string(value[:min(len(value), maxTagTextBytes)])
			case "covr":
				if tags.CoverArt == nil {
					tags.setCover(value)
				}
			}
		}
		start = end
	}
	return tags
}

func findMP4Box(r io.ReaderAt, start, limit int64, target string) (int64, int64) {
	for count := 0; start < limit && count < 32; count++ {
		name, payload, end := readMP4Box(r, start, limit)
		if end == 0 {
			break
		}
		if name == target {
			return payload, end
		}
		start = end
	}
	return 0, 0
}

func readMP4Box(r io.ReaderAt, start, limit int64) (string, int64, int64) {
	var header [8]byte
	if limit-start < 8 {
		return "", 0, 0
	}
	if _, err := r.ReadAt(header[:], start); err != nil {
		return "", 0, 0
	}
	size := uint64(binary.BigEndian.Uint32(header[:4]))
	name := string(header[4:8])
	width := int64(8)
	switch size {
	case 0:
		size = uint64(limit - start)
	case 1:
		width = 16
		if limit-start < width {
			return "", 0, 0
		}
		if _, err := r.ReadAt(header[:], start+8); err != nil {
			return "", 0, 0
		}
		size = binary.BigEndian.Uint64(header[:])
	}
	if size < uint64(width) || size > uint64(limit-start) {
		return "", 0, 0
	}
	return name, start + width, start + int64(size)
}

func cleanAudioTag(value string) string {
	value = value[:min(len(value), maxTagTextBytes)]
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == utf8.RuneError || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, value))
}

func (tags *AudioPreviewMetadata) setCover(data []byte) bool {
	if len(data) == 0 || len(data) > maxCoverArtBytes {
		return false
	}
	mediaType := http.DetectContentType(data)
	switch mediaType {
	case "image/jpeg", "image/png", "image/gif":
		config, _, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil || config.Width < 1 || config.Height < 1 || config.Width > 4096 || config.Height > 4096 {
			return false
		}
		tags.CoverArt = &AudioCoverArt{MediaType: mediaType, Data: data}
		return true
	default:
		return false
	}
}
