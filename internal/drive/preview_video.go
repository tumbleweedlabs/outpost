package drive

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	maxVideoReadBytes     = 4 << 20 // Per helper, plus the shared bounded format sniff.
	maxVideoReadChunk     = 128 << 10
	maxVideoResponseBytes = 512 << 10
	maxVideoReads         = 192
)

type VideoPreviewMetadata struct {
	Width           int     `json:"width,omitempty" doc:"Encoded video width in pixels."`
	Height          int     `json:"height,omitempty" doc:"Encoded video height in pixels."`
	DurationSeconds float64 `json:"duration_seconds,omitempty"`
	VideoCodec      string  `json:"video_codec,omitempty"`
	AudioCodec      string  `json:"audio_codec,omitempty"`
}

func (tools previewTools) renderVideo(ctx context.Context, content *Content, mediaType string) (*Thumbnail, error) {
	dir, err := os.MkdirTemp("", "outpost-preview-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	result := &Thumbnail{}
	if tools.ffprobe != "" {
		// Probe the primary video stream and optional audio codec in one pass.
		args := []string{"-v", "error", "-show_entries",
			"stream=codec_type,codec_name,width,height:stream_disposition=attached_pic:format=duration", "-of", "json"}
		data, err := tools.runVideoTool(ctx, dir, tools.ffprobe, content, mediaType, args, nil)
		if errors.Is(err, ErrContentChanged) {
			return nil, err
		}
		if err == nil {
			result.video = parseVideoMetadata(data)
		}
	}
	if tools.ffmpeg != "" && ctx.Err() == nil {
		path := filepath.Join(dir, "poster.png")
		args := []string{"-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", "-max_pixels", strconv.Itoa(maxThumbnailPixels)}
		output := []string{"-map", "0:V:0", "-frames:v", "1", "-an", "-sn", "-dn", "-map_metadata", "-1",
			"-vf", "scale=w='min(400,iw)':h='min(400,ih)':force_original_aspect_ratio=decrease",
			"-threads", "1", "-f", "image2", "-update", "1", path}
		_, err := tools.runVideoTool(ctx, dir, tools.ffmpeg, content, mediaType, args, output)
		if errors.Is(err, ErrContentChanged) {
			return nil, err
		}
		if err == nil {
			result.Bytes, result.MediaType, _ = readToolPicture(path, thumbnailEdge)
		}
	}
	if len(result.Bytes) == 0 && result.video == nil {
		return nil, ErrThumbnailUnsupported
	}
	return result, nil
}

func (tools previewTools) runVideoTool(ctx context.Context, dir, tool string, content *Content, mediaType string, args, output []string) ([]byte, error) {
	demuxer := ""
	switch mediaType {
	case "video/mp4", "video/quicktime":
		demuxer = "mov"
		args = append(args, "-enable_drefs", "0", "-use_absolute_path", "0")
	case "video/webm", "video/x-matroska":
		demuxer = "matroska"
	case "video/x-msvideo":
		demuxer = "avi"
	case "video/ogg":
		demuxer = "ogg"
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	tokenPath := "/" + rand.Text()
	addr := listener.Addr().String()
	input := &videoPreviewInput{remaining: maxVideoReadBytes, content: content}
	loopbackContext, stop := context.WithCancel(ctx)
	defer stop()
	server := &http.Server{
		BaseContext:       func(net.Listener) context.Context { return loopbackContext },
		ReadHeaderTimeout: 2 * time.Second, WriteTimeout: thumbnailTimeout, MaxHeaderBytes: 4096,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet || r.Host != addr || r.URL.Path != tokenPath || r.URL.RawQuery != "" || strings.Contains(r.Header.Get("Range"), ",") {
				http.NotFound(w, r)
				return
			}
			// A seek can open a new request before the helper drains its
			// previous one. Limit read-ahead without serializing responses.
			r.Header.Set("Range", boundedVideoRange(r.Header.Get("Range"), content.Size))
			w.Header().Set("Content-Type", "application/octet-stream")
			http.ServeContent(w, r, "media", time.Time{}, io.NewSectionReader(videoRangeReader{r.Context(), input}, 0, content.Size))
		}),
	}
	go func() { _ = server.Serve(listener) }()
	args = append(args, "-f", demuxer, "-protocol_whitelist", "http,tcp", "-probesize", "1048576",
		"-analyzeduration", "1000000", "-reconnect", "1", "-reconnect_delay_max", "1",
		"-i", "http://"+addr+tokenPath)
	data, err := tools.run(ctx, dir, tool, append(args, output...)...)
	stop()
	_ = server.Close()
	// Close can race a just-starting Serve or an in-flight request.
	_ = listener.Close()
	input.mu.Lock()
	defer input.mu.Unlock()
	if input.changed {
		return nil, ErrContentChanged
	}
	return data, err
}

// Cap a single response while preserving the total size for subsequent seeks.
// FFmpeg reconnects at its current offset if it needs the following window.
func boundedVideoRange(header string, size int64) string {
	if header == "" {
		header = "bytes=0-"
	}
	spec, ok := strings.CutPrefix(header, "bytes=")
	if !ok {
		return header
	}
	first, last, ok := strings.Cut(spec, "-")
	if !ok {
		return header
	}
	if first == "" {
		if suffix, err := strconv.ParseInt(last, 10, 64); err == nil && suffix > 0 && size > 0 {
			return fmt.Sprintf("bytes=%d-%d", size-min(size, suffix, maxVideoResponseBytes), size-1)
		}
		return header
	}
	start, err := strconv.ParseInt(first, 10, 64)
	if err != nil || start < 0 || start >= size {
		return header
	}
	end := start + min(size-start, maxVideoResponseBytes) - 1
	if last != "" {
		requested, err := strconv.ParseInt(last, 10, 64)
		if err != nil || requested < start {
			return header
		}
		end = min(end, requested)
	}
	return fmt.Sprintf("bytes=%d-%d", start, end)
}

type videoPreviewInput struct {
	mu        sync.Mutex
	content   *Content
	remaining int
	reads     int
	changed   bool
}

type videoRangeReader struct {
	ctx   context.Context
	input *videoPreviewInput
}

func (r videoRangeReader) ReadAt(p []byte, off int64) (int, error) {
	input := r.input
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	input.mu.Lock()
	if input.remaining <= 0 || input.reads >= maxVideoReads {
		input.mu.Unlock()
		return 0, ErrThumbnailTooLarge
	}
	count := min(len(p), input.remaining, maxVideoReadChunk)
	input.remaining -= count
	input.reads++
	input.mu.Unlock()
	var n int
	var err error
	if reader, ok := input.content.Reader.(*s3ContentReader); ok {
		n, err = reader.readVideoRange(r.ctx, p[:count], off)
	} else {
		n, err = input.content.Reader.(io.ReaderAt).ReadAt(p[:count], off)
	}
	if errors.Is(err, ErrContentChanged) {
		input.mu.Lock()
		input.changed = true
		input.mu.Unlock()
	}
	if err == nil && count < len(p) {
		err = ErrThumbnailTooLarge
	}
	return n, err
}

// Unlike ordinary streams, video helpers require an exact, version-pinned S3
// range. Refuse a backend's full-object response rather than skipping bytes.
func (r *s3ContentReader) readVideoRange(ctx context.Context, p []byte, offset int64) (int, error) {
	if r.rawETag == "" {
		return 0, ErrThumbnailUnsupported
	}
	end := offset + int64(len(p)) - 1
	response, err := r.client.GetObject(ctx, r.key, s3GetOptions{
		Range: fmt.Sprintf("bytes=%d-%d", offset, end), IfMatch: r.rawETag,
	})
	if errors.Is(err, ErrNotFound) {
		return 0, ErrContentChanged
	}
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	if response.ETag != "" && response.ETag != r.rawETag {
		return 0, ErrContentChanged
	}
	if response.StatusCode != http.StatusPartialContent ||
		response.ContentRange != fmt.Sprintf("bytes %d-%d/%d", offset, end, r.size) {
		return 0, ErrThumbnailUnsupported
	}
	return io.ReadFull(response.Body, p)
}

func parseVideoMetadata(data []byte) *VideoPreviewMetadata {
	var response struct {
		Format  struct{ Duration string }
		Streams []struct {
			CodecType     string `json:"codec_type"`
			CodecName     string `json:"codec_name"`
			Width, Height int
			Disposition   struct {
				AttachedPicture int `json:"attached_pic"`
			}
		}
	}
	if err := json.Unmarshal(data, &response); err != nil {
		return nil
	}
	var video VideoPreviewMetadata
	if duration, err := strconv.ParseFloat(response.Format.Duration, 64); err == nil && duration > 0 && !math.IsInf(duration, 0) {
		video.DurationSeconds = duration
	}
	for _, stream := range response.Streams {
		switch stream.CodecType {
		case "video":
			if stream.Disposition.AttachedPicture == 0 && video.VideoCodec == "" && thumbnailDimensionsOK(stream.Width, stream.Height) {
				video.Width, video.Height, video.VideoCodec = stream.Width, stream.Height, stream.CodecName
			}
		case "audio":
			if video.AudioCodec == "" {
				video.AudioCodec = stream.CodecName
			}
		}
	}
	if video.VideoCodec == "" {
		return nil
	}
	return &video
}
