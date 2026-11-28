package drive

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"

	"github.com/gen2brain/gav1d/avif"
	"github.com/gen2brain/vpx/webp"
	"golang.org/x/image/bmp"
	"golang.org/x/image/draw"
)

const (
	thumbnailEdge        = 400
	displayPreviewEdge   = 1920
	displayPreviewBytes  = 10_000_000
	displayPreviewPixels = 24_000_000
	maxThumbnailBytes    = 200 * 1024 * 1024
	maxThumbnailPixels   = 100_000_000
	maxEXIFBytes         = 64 * 1024
)

func thumbnailDimensionsOK(width, height int) bool {
	return width > 0 && height > 0 && width <= maxThumbnailPixels/height
}

func decodeThumbnailConfig(r io.Reader, mediaType string) (image.Config, error) {
	switch mediaType {
	case "image/avif":
		return avif.DecodeConfig(r)
	case "image/webp":
		return webp.DecodeConfig(r)
	case "image/bmp":
		return bmp.DecodeConfig(r)
	default:
		cfg, _, err := image.DecodeConfig(r)
		return cfg, err
	}
}

func renderThumbnail(ctx context.Context, raw []byte, mediaType string, variant PreviewVariant, inheritedOrientation int) ([]byte, string, error) {
	edge := thumbnailEdge
	if variant == DisplayPreviewVariant {
		edge = displayPreviewEdge
	}
	source := bytes.NewReader(raw)
	cfg, err := decodeThumbnailConfig(source, mediaType)
	if err != nil {
		return nil, "", ErrThumbnailUnsupported
	}
	if !thumbnailDimensionsOK(cfg.Width, cfg.Height) {
		return nil, "", ErrThumbnailTooLarge
	}
	source.Reset(raw)
	input := io.NewSectionReader(thumbnailReaderAt{ctx, source}, 0, int64(len(raw)))
	var decoded image.Image
	switch mediaType {
	case "image/avif":
		decoded, err = avif.Decode(input, avif.Options{AutoRotate: true, FrameSizeLimit: maxThumbnailPixels})
	case "image/webp":
		decoded, err = webp.Decode(input, webp.Options{FrameSizeLimit: maxThumbnailPixels, Threads: 1})
	case "image/bmp":
		decoded, err = bmp.Decode(input)
	default:
		decoded, _, err = image.Decode(input)
	}
	if ctx.Err() != nil {
		return nil, "", ctx.Err()
	}
	if err != nil {
		return nil, "", ErrThumbnailUnsupported
	}
	if mediaType == "image/gif" {
		logicalScreen := image.Rect(0, 0, cfg.Width, cfg.Height)
		if decoded.Bounds() != logicalScreen {
			decoded = gifCanvas{decoded, logicalScreen}
		}
	}
	bounds := decoded.Bounds()
	if !thumbnailDimensionsOK(bounds.Dx(), bounds.Dy()) {
		return nil, "", ErrThumbnailTooLarge
	}
	width, height := bounds.Dx(), bounds.Dy()
	if factor := max(width, height) / edge; factor >= 2 {
		reduced, err := reduceThumbnail(ctx, decoded, factor)
		if err != nil {
			return nil, "", err
		}
		decoded, bounds = reduced, reduced.Bounds()
	}
	if longest := max(width, height); longest > edge {
		width = max(1, (width*edge+longest/2)/longest)
		height = max(1, (height*edge+longest/2)/longest)
	}
	scaled := image.NewNRGBA(image.Rect(0, 0, width, height))
	draw.BiLinear.Scale(scaled, scaled.Bounds(), decoded, bounds, draw.Src, nil)
	orientation := imageOrientation(bytes.NewReader(raw), int64(len(raw)), mediaType)
	if orientation == 0 && inheritedOrientation > 1 {
		orientation = inheritedOrientation
	}
	picture := orientedImage{scaled, orientation}

	var result bytes.Buffer
	if variant == DisplayPreviewVariant {
		err := webp.Encode(&result, picture, webp.EncodeOptions{Quality: 85, Method: 2, Threads: 1})
		return result.Bytes(), "image/webp", err
	}
	if mediaType == "image/jpeg" {
		err := jpeg.Encode(&result, picture, &jpeg.Options{Quality: 85})
		return result.Bytes(), "image/jpeg", err
	}
	err = png.Encode(&result, picture)
	return result.Bytes(), "image/png", err
}

// Average source pixels before the final resample to remove fine patterns
// that a small point-sampling kernel would turn into apparent texture.
func reduceThumbnail(ctx context.Context, source image.Image, factor int) (*image.RGBA, error) {
	bounds := source.Bounds()
	width, height := max(1, bounds.Dx()/factor), max(1, bounds.Dy()/factor)
	result := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := range height {
		top := bounds.Min.Y + y*bounds.Dy()/height
		bottom := bounds.Min.Y + (y+1)*bounds.Dy()/height
		for x := range width {
			left := bounds.Min.X + x*bounds.Dx()/width
			right := bounds.Min.X + (x+1)*bounds.Dx()/width
			var r, g, b, a uint64
			for sy := top; sy < bottom; sy++ {
				if err := ctx.Err(); err != nil {
					return nil, err
				}
				for sx := left; sx < right; sx++ {
					red, green, blue, alpha := source.At(sx, sy).RGBA()
					r, g, b, a = r+uint64(red), g+uint64(green), b+uint64(blue), a+uint64(alpha)
				}
			}
			weight := uint64((right-left)*(bottom-top)) * 257
			result.SetRGBA(x, y, color.RGBA{
				R: uint8(r / weight), G: uint8(g / weight), B: uint8(b / weight), A: uint8(a / weight),
			})
		}
	}
	return result, nil
}

// avifMetadataEnd keeps the complete boxes in the bounded metadata window.
// A large media or padding box can follow the dimensions in the meta box.
func avifMetadataEnd(r io.ReaderAt, size int64) int64 {
	limit := min(size, maxImageHeaderRead)
	var header [16]byte
	var offset int64
	for count := 0; count < 64 && offset+8 <= limit; count++ {
		if _, err := r.ReadAt(header[:8], offset); err != nil {
			break
		}
		length := uint64(binary.BigEndian.Uint32(header[:4]))
		headerSize := uint64(8)
		switch length {
		case 0:
			length = uint64(size - offset)
		case 1:
			headerSize = 16
			if offset+16 > limit {
				return offset
			}
			if _, err := r.ReadAt(header[8:], offset+8); err != nil {
				return offset
			}
			length = binary.BigEndian.Uint64(header[8:])
		}
		if length < headerSize || length > uint64(limit-offset) {
			break
		}
		offset += int64(length)
	}
	return offset
}

// A GIF's first frame may only cover part of the logical screen. Keep its
// placement and transparent margins without allocating another full-size image.
type gifCanvas struct {
	image.Image
	screen image.Rectangle
}

func (img gifCanvas) Bounds() image.Rectangle { return img.screen }

func (img gifCanvas) At(x, y int) color.Color {
	if !image.Pt(x, y).In(img.Image.Bounds()) {
		return color.Transparent
	}
	return img.Image.At(x, y)
}

type thumbnailReaderAt struct {
	ctx    context.Context
	reader io.ReaderAt
}

func (r thumbnailReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.ReadAt(p, off)
}

type orientedImage struct {
	*image.NRGBA
	orientation int
}

func (img orientedImage) Bounds() image.Rectangle {
	bounds := img.NRGBA.Bounds()
	if img.orientation >= 5 {
		return image.Rect(0, 0, bounds.Dy(), bounds.Dx())
	}
	return bounds
}

func (img orientedImage) At(x, y int) color.Color {
	width, height := img.NRGBA.Bounds().Dx(), img.NRGBA.Bounds().Dy()
	switch img.orientation {
	case 2:
		x = width - 1 - x
	case 3:
		x, y = width-1-x, height-1-y
	case 4:
		y = height - 1 - y
	case 5:
		x, y = y, x
	case 6:
		x, y = y, height-1-x
	case 7:
		x, y = width-1-y, height-1-x
	case 8:
		x, y = width-1-y, x
	}
	return img.NRGBA.At(x, y)
}

// imageOrientation reads only bounded metadata, skipping over pixel chunks.
func imageOrientation(r io.ReaderAt, size int64, mediaType string) int {
	var offset int64
	switch mediaType {
	case "image/jpeg":
		offset = 2
	case "image/png":
		offset = 8
	case "image/webp":
		offset = 12
	default:
		return 0 // AVIF's decoder applies the container transforms.
	}
	var chunk [8]byte
	for count := 0; count < 64 && offset+int64(len(chunk)) <= size; count++ {
		if _, err := r.ReadAt(chunk[:], offset); err != nil {
			break
		}
		var exif bool
		var length, padding int64
		switch mediaType {
		case "image/jpeg":
			// JPEG segments before Start of Scan carry the metadata.
			if chunk[0] != 0xff || chunk[1] == 0xda || chunk[1] == 0xd9 {
				return 0
			}
			if chunk[1] == 0xff {
				offset++
				continue
			}
			exif = chunk[1] == 0xe1
			length = int64(binary.BigEndian.Uint16(chunk[2:4])) - 2
			offset += 4
		case "image/png":
			exif = string(chunk[4:8]) == "eXIf"
			length, padding = int64(binary.BigEndian.Uint32(chunk[0:4])), 4 // CRC
			offset += 8
		case "image/webp":
			exif = string(chunk[0:4]) == "EXIF"
			length = int64(binary.LittleEndian.Uint32(chunk[4:8]))
			padding = length % 2
			offset += 8
		}
		if length < 0 || length > size-offset {
			break
		}
		if exif && length <= maxEXIFBytes {
			data := make([]byte, length)
			if _, err := r.ReadAt(data, offset); err != nil {
				break
			}
			data, found := bytes.CutPrefix(data, []byte("Exif\x00\x00"))
			if mediaType != "image/jpeg" || found {
				if orientation := tiffOrientation(data); orientation != 0 {
					return orientation
				}
			}
		}
		offset += length + padding
	}
	return 0
}

func tiffOrientation(data []byte) int {
	if len(data) < 8 {
		return 0
	}
	var order binary.ByteOrder
	switch string(data[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 0
	}
	if order.Uint16(data[2:4]) != 42 {
		return 0
	}
	offset := int64(order.Uint32(data[4:8]))
	if offset < 8 || offset+2 > int64(len(data)) {
		return 0
	}
	count := int(order.Uint16(data[offset : offset+2]))
	data = data[offset+2:]
	for index := 0; index < count && len(data) >= 12; index, data = index+1, data[12:] {
		if order.Uint16(data[:2]) == 0x0112 && order.Uint16(data[2:4]) == 3 && order.Uint32(data[4:8]) == 1 {
			if orientation := int(order.Uint16(data[8:10])); orientation >= 1 && orientation <= 8 {
				return orientation
			}
		}
	}
	return 0
}

func previewImageType(data []byte) string {
	switch {
	case bytes.HasPrefix(data, []byte{0xff, 0xd8}):
		return "image/jpeg"
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		return "image/png"
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return "image/webp"
	default:
		return ""
	}
}
