package drive

import (
	"bytes"
	"encoding/binary"
	"image/jpeg"
)

const rawPreviewMediaType = "image/x-camera-raw"

func rawTIFFExtension(ext string) bool {
	switch ext {
	case ".dng", ".cr2", ".nef", ".arw":
		return true
	default:
		return false
	}
}

// TIFF-based RAWs commonly store complete JPEG bitstreams in a preview IFD.
// Only read declared byte ranges. Sensor strips and JPEG tables by themselves
// cannot become thumbnails.
func embeddedRawJPEG(data []byte) ([]byte, int) {
	if len(data) < 8 {
		return nil, 0
	}
	var order binary.ByteOrder
	switch string(data[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return embeddedCR3JPEG(data)
	}

	type span struct{ start, size uint32 }
	var best []byte
	bestPixels := 0
	consider := func(candidate span) {
		start, end := int64(candidate.start), int64(candidate.start)+int64(candidate.size)
		if start < 8 || end > int64(len(data)) || candidate.size < 4 {
			return
		}
		jpg := data[start:end]
		if !bytes.HasPrefix(jpg, []byte{0xff, 0xd8, 0xff}) {
			return
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(jpg[:min(len(jpg), maxImageHeaderRead)]))
		if err == nil && thumbnailDimensionsOK(cfg.Width, cfg.Height) && cfg.Width*cfg.Height > bestPixels {
			best, bestPixels = jpg, cfg.Width*cfg.Height
		}
	}

	const maxIFDs = 32
	ifds := []uint32{order.Uint32(data[4:8])}
	seen := make(map[uint32]bool)
	for i := 0; i < len(ifds); i++ {
		offset := int64(ifds[i])
		if offset < 8 || offset+2 > int64(len(data)) || seen[ifds[i]] {
			continue
		}
		seen[ifds[i]] = true
		count := int64(order.Uint16(data[offset:]))
		end := offset + 2 + count*12
		if count > 512 || end+4 > int64(len(data)) {
			continue
		}
		var interchange, strip span
		var compression uint32
		for entry := offset + 2; entry < end; entry += 12 {
			field := data[entry : entry+12]
			tag, typ := order.Uint16(field), order.Uint16(field[2:])
			items, value := order.Uint32(field[4:]), order.Uint32(field[8:])
			if tag == 330 && (typ == 4 || typ == 13) && items > 1 && items <= maxIFDs {
				start, end := int64(value), int64(value)+int64(items)*4
				if end <= int64(len(data)) {
					for off := start; off < end && len(ifds) < maxIFDs; off += 4 {
						ifds = append(ifds, order.Uint32(data[off:]))
					}
				}
			}
			if items != 1 || (typ != 3 && typ != 4 && typ != 13) {
				continue
			}
			if typ == 3 {
				value = uint32(order.Uint16(field[8:]))
			}
			switch tag {
			case 259:
				compression = value
			case 273:
				strip.start = value
			case 279:
				strip.size = value
			case 330:
				if len(ifds) < maxIFDs {
					ifds = append(ifds, value)
				}
			case 513:
				interchange.start = value
			case 514:
				interchange.size = value
			}
		}
		consider(interchange)
		if compression == 6 || compression == 7 {
			consider(strip)
		}
		if len(ifds) < maxIFDs {
			ifds = append(ifds, order.Uint32(data[end:]))
		}
	}
	return best, tiffOrientation(data)
}

// CR3 stores PRVW in the top-level preview UUID and keeps its TIFF IFD0
// orientation in the Canon metadata UUID within the movie box.
func embeddedCR3JPEG(data []byte) ([]byte, int) {
	const previewUUID = "\xea\xf4\x2b\x5e\x1c\x98\x4b\x88\xb9\xfb\xb7\xdc\x40\x6e\x4d\x16"
	var embedded []byte
	orientation := 0
	for boxes := 0; boxes < 128 && len(data) != 0; boxes++ {
		var kind string
		var payload []byte
		kind, payload, data = nextRawBox(data)
		switch kind {
		case "moov":
			orientation = cr3Orientation(payload)
		case "uuid":
			if len(payload) < 48 || string(payload[:16]) != previewUUID {
				continue
			}
			kind, preview, _ := nextRawBox(payload[24:])
			if kind == "PRVW" && len(preview) >= 16 {
				size := int64(binary.BigEndian.Uint32(preview[12:]))
				if size > 0 && size <= int64(len(preview)-16) {
					embedded = preview[16 : 16+size]
				}
			}
		}
	}
	return embedded, orientation
}

func cr3Orientation(movie []byte) int {
	const metadataUUID = "\x85\xc0\xb6\x87\x82\x0f\x11\xe0\x81\x11\xf4\xce\x46\x2b\x6a\x48"
	for boxes := 0; boxes < 128 && len(movie) != 0; boxes++ {
		var kind string
		var payload []byte
		kind, payload, movie = nextRawBox(movie)
		if kind != "uuid" || len(payload) < 16 || string(payload[:16]) != metadataUUID {
			continue
		}
		metadata := payload[16:]
		for fields := 0; fields < 128 && len(metadata) != 0; fields++ {
			kind, payload, metadata = nextRawBox(metadata)
			if kind == "CMT1" {
				return tiffOrientation(payload)
			}
		}
	}
	return 0
}

func nextRawBox(data []byte) (kind string, payload, rest []byte) {
	if len(data) < 8 {
		return "", nil, nil
	}
	size := uint64(binary.BigEndian.Uint32(data))
	header := uint64(8)
	switch size {
	case 0:
		size = uint64(len(data))
	case 1:
		if len(data) < 16 {
			return "", nil, nil
		}
		size, header = binary.BigEndian.Uint64(data[8:]), 16
	}
	if size < header || size > uint64(len(data)) {
		return "", nil, nil
	}
	return string(data[4:8]), data[header:size], data[size:]
}
