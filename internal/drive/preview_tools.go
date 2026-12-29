package drive

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	previewProcessMemory = 1 << 30
	previewMaxOutput     = 16 << 20
	previewMaxToolText   = 128 << 10
)

type previewTools struct {
	prlimit, vips, vipsHeader, pdf, ffmpeg, ffprobe string
}

func detectPreviewTools() previewTools {
	var tools previewTools
	if runtime.GOOS != "linux" {
		return tools
	}
	look := func(name string) string {
		path, _ := exec.LookPath(name)
		return path
	}
	tools.prlimit = look("prlimit")
	if tools.prlimit != "" {
		tools.vips, tools.vipsHeader = look("vips"), look("vipsheader")
		tools.pdf, tools.ffmpeg, tools.ffprobe = look("pdftoppm"), look("ffmpeg"), look("ffprobe")
	}
	return tools
}

type PreviewToolCapabilities struct {
	HEICTIFF      bool `json:"heic_tiff" doc:"Isolated HEIC and TIFF rendering tools are installed."`
	PDFCover      bool `json:"pdf_cover" doc:"The isolated PDF cover renderer is installed."`
	VideoPoster   bool `json:"video_poster" doc:"The isolated video poster renderer is installed."`
	VideoMetadata bool `json:"video_metadata" doc:"The isolated video metadata reader is installed."`
}

func (tools previewTools) capabilities() PreviewToolCapabilities {
	return PreviewToolCapabilities{
		HEICTIFF: tools.vips != "" && tools.vipsHeader != "",
		PDFCover: tools.pdf != "", VideoPoster: tools.ffmpeg != "", VideoMetadata: tools.ffprobe != "",
	}
}

func (s *Service) PreviewToolCapabilities() PreviewToolCapabilities {
	return s.previews.Capabilities()
}

func (tools previewTools) run(ctx context.Context, dir, tool string, args ...string) ([]byte, error) {
	limits := []string{
		fmt.Sprintf("--as=%d", previewProcessMemory),
		fmt.Sprintf("--fsize=%d", previewMaxOutput),
		"--core=0", "--", tool,
	}
	cmd := exec.CommandContext(ctx, tools.prlimit, append(limits, args...)...)
	cmd.Dir = dir
	// Limit the environment to keep instance secrets and proxy configuration
	// out of media processes. Filenames and URLs come only from this worker.
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C", "LC_ALL=C", "HOME=" + dir, "TMPDIR=" + dir}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}
		return err
	}
	cmd.WaitDelay = time.Second
	var output boundedToolOutput
	cmd.Stdout = &output
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrThumbnailUnsupported
	}
	return output.data.Bytes(), nil
}

type boundedToolOutput struct{ data bytes.Buffer }

func (out *boundedToolOutput) Write(data []byte) (int, error) {
	if len(data) > previewMaxToolText-out.data.Len() {
		return 0, ErrThumbnailTooLarge
	}
	return out.data.Write(data)
}

func (tools previewTools) renderPhotoOrPDF(ctx context.Context, raw []byte, mediaType string, variant PreviewVariant) ([]byte, string, error) {
	dir, err := os.MkdirTemp("", "outpost-preview-")
	if err != nil {
		return nil, "", err
	}
	defer func() { _ = os.RemoveAll(dir) }()

	input := filepath.Join(dir, "input")
	if err := os.WriteFile(input, raw, 0600); err != nil {
		return nil, "", err
	}
	if mediaType == "application/pdf" {
		output := filepath.Join(dir, "cover")
		if _, err := tools.run(ctx, dir, tools.pdf, "-f", "1", "-l", "1", "-scale-to", "400", "-singlefile", "-png", input, output); err != nil {
			return nil, "", err
		}
		return readToolPicture(output+".png", thumbnailEdge)
	}

	// Check the full-resolution dimensions before decoding, including formats
	// whose embedded thumbnail would otherwise let an oversized file pass.
	var dimensions [2]int
	for i, field := range []string{"width", "height"} {
		header, err := tools.run(ctx, dir, tools.vipsHeader, "-f", field, input)
		if err != nil {
			return nil, "", err
		}
		dimensions[i], err = strconv.Atoi(strings.TrimSpace(string(header)))
		if err != nil {
			return nil, "", ErrThumbnailUnsupported
		}
	}
	if !thumbnailDimensionsOK(dimensions[0], dimensions[1]) {
		return nil, "", ErrThumbnailTooLarge
	}
	edge := thumbnailEdge
	if variant == DisplayPreviewVariant {
		edge = displayPreviewEdge
	}
	output := filepath.Join(dir, "photo.webp")
	side := strconv.Itoa(edge)
	if _, err := tools.run(ctx, dir, tools.vips, "thumbnail", input, output+"[Q=85,keep=none]", side,
		"--height", side, "--size", "down", "--vips-concurrency=1", "--vips-cache-max=0"); err != nil {
		return nil, "", err
	}
	return readToolPicture(output, edge)
}

func readToolPicture(file string, edge int) ([]byte, string, error) {
	info, err := os.Stat(file)
	if err != nil || info.Size() > previewMaxOutput || !info.Mode().IsRegular() {
		return nil, "", ErrThumbnailUnsupported
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, "", err
	}
	mediaType := previewImageType(data)
	cfg, err := decodeThumbnailConfig(bytes.NewReader(data), mediaType)
	if err != nil || mediaType == "" || cfg.Width <= 0 || cfg.Height <= 0 || max(cfg.Width, cfg.Height) > edge {
		return nil, "", ErrThumbnailUnsupported
	}
	return data, mediaType, nil
}
