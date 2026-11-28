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
	var meta drive.PreviewMetadata
	switch {
	case target.Share.Kind == "folder":
		meta, err = s.drive.InspectSharedPreview(ctx, target.location(relative))
	case relative != "":
		return drive.PreviewDetails{}, ErrUnavailable
	default:
		meta, err = s.drive.InspectPreview(ctx, target.WorkspaceID, target.ItemID, false)
	}
	if err != nil {
		return drive.PreviewDetails{}, s.publicItemError(target, clientIP, err)
	}
	if meta.Handler == "video" {
		current, err := s.recheckPreviewGrant(ctx, token, unlock)
		if err != nil {
			return drive.PreviewDetails{}, err
		}
		if current.Share.Kind == "folder" {
			content, err := s.openPublicFile(ctx, current, relative)
			if err != nil {
				return drive.PreviewDetails{}, s.publicItemError(current, clientIP, err)
			}
			_ = content.Reader.Close()
			if content.ID != meta.ItemID {
				return drive.PreviewDetails{}, ErrUnavailable
			}
		}
	}
	return meta.PreviewDetails, nil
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
		content, meta, err = s.drive.OpenSharedPreview(ctx, target.location(relative))
	case relative != "":
		return nil, drive.PreviewDetails{}, ErrUnavailable
	default:
		content, meta, err = s.drive.OpenPreviewContent(ctx, target.WorkspaceID, target.ItemID, false)
	}
	return content, meta.PreviewDetails, s.publicItemError(target, clientIP, err)
}

// OpenPublicDerivedPreview checks the Share Link and its live file before serving a derivative.
func (s *Service) OpenPublicDerivedPreview(ctx context.Context, token, clientIP, unlock, relative string, variant drive.PreviewVariant, version string) (*drive.Thumbnail, error) {
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return nil, err
	}
	var thumb *drive.Thumbnail
	switch {
	case target.Share.Kind == "folder":
		thumb, err = s.drive.OpenSharedDerivedPreview(ctx, target.location(relative), variant, version)
	case relative != "":
		return nil, ErrUnavailable
	default:
		thumb, err = s.drive.OpenDerivedPreview(ctx, target.WorkspaceID, target.ItemID, false, variant, version)
	}
	// Generation may wait. Recheck policy and the unlock grant before
	// returning bytes, a failure, or a retry response.
	current, grantErr := s.recheckPreviewGrant(ctx, token, unlock)
	if grantErr != nil {
		return nil, grantErr
	}
	if err != nil {
		return nil, s.publicItemError(current, clientIP, err)
	}
	if thumb == nil {
		// The worker's wait can expire before Drive rechecks the scoped file.
		content, err := s.openPublicFile(ctx, current, relative)
		if err != nil {
			return nil, s.publicItemError(current, clientIP, err)
		}
		_ = content.Reader.Close()
		if version != "" && content.ETag != version {
			return nil, drive.ErrContentChanged
		}
	} else if len(thumb.Bytes) == 0 {
		return nil, drive.ErrThumbnailUnsupported
	}
	return thumb, nil
}

func (s *Service) recheckPreviewGrant(ctx context.Context, token, unlock string) (ResolvedPublic, error) {
	current, err := s.lookupPublic(ctx, token)
	if err != nil {
		return ResolvedPublic{}, err
	}
	if current.PasswordProtected && !s.validUnlock(current, unlock) {
		return ResolvedPublic{}, ErrLocked
	}
	return current, nil
}
