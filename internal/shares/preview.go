package shares

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// InspectPublicPreview inspects the requested live file within the Share Link.
func (s *Service) InspectPublicPreview(ctx context.Context, token, clientIP, unlock, relative string) (drive.PreviewDetails, error) {
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, shareRequest)
	if err != nil {
		return drive.PreviewDetails{}, err
	}
	if target.Share.Kind == "folder" {
		content, meta, err := s.drive.OpenSharedPreview(ctx, target.location(relative), true)
		if err == nil {
			_ = content.Reader.Close()
		}
		return meta.PreviewDetails, s.publicItemError(target, clientIP, err)
	}
	if relative != "" {
		return drive.PreviewDetails{}, ErrUnavailable
	}
	meta, err := s.drive.InspectPreview(ctx, target.WorkspaceID, target.ItemID, false)
	return meta.PreviewDetails, s.publicItemError(target, clientIP, err)
}

// OpenPublicPreviewContent streams the content-inspected representation used
// in Drive after authorizing the Share Link and its live file.
func (s *Service) OpenPublicPreviewContent(ctx context.Context, token, clientIP, unlock, relative string) (*drive.Content, drive.PreviewDetails, error) {
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return nil, drive.PreviewDetails{}, err
	}
	var content *drive.Content
	var meta drive.PreviewMetadata
	switch {
	case target.Share.Kind == "folder":
		content, meta, err = s.drive.OpenSharedPreview(ctx, target.location(relative), false)
	case relative != "":
		return nil, drive.PreviewDetails{}, ErrUnavailable
	default:
		content, meta, err = s.drive.OpenPreviewContent(ctx, target.WorkspaceID, target.ItemID, false)
	}
	return content, meta.PreviewDetails, s.publicItemError(target, clientIP, err)
}

// OpenPublicThumbnail uses Drive's live-file check before any cache lookup.
func (s *Service) OpenPublicThumbnail(ctx context.Context, token, clientIP, unlock, relative string) (*drive.Thumbnail, error) {
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return nil, err
	}
	var thumb *drive.Thumbnail
	switch {
	case target.Share.Kind == "folder":
		thumb, err = s.drive.OpenSharedThumbnail(ctx, target.location(relative))
	case relative != "":
		return nil, ErrUnavailable
	default:
		thumb, err = s.drive.OpenThumbnail(ctx, target.WorkspaceID, target.ItemID, false)
	}
	if err != nil {
		return nil, s.publicItemError(target, clientIP, err)
	}
	// Generation may wait. Recheck policy and the unlock grant before
	// returning bytes or telling the recipient to retry.
	current, err := s.lookupPublic(ctx, token)
	if err != nil {
		return nil, err
	}
	if current.PasswordProtected && !s.validUnlock(current, unlock) {
		return nil, ErrLocked
	}
	if thumb == nil {
		// The worker's wait can expire before Drive rechecks the scoped file.
		content, err := s.openPublicFile(ctx, current, relative)
		if err != nil {
			return nil, s.publicItemError(current, clientIP, err)
		}
		_ = content.Reader.Close()
	}
	return thumb, nil
}
