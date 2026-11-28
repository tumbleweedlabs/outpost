package shares

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// InspectPublicPreview inspects only the visible file bound to the Share Link.
func (s *Service) InspectPublicPreview(ctx context.Context, token, clientIP, unlock string) (drive.PreviewDetails, error) {
	target, err := s.authorizePublicFile(ctx, token, clientIP, unlock, shareRequest)
	if err != nil {
		return drive.PreviewDetails{}, err
	}
	meta, err := s.drive.InspectPreview(ctx, target.WorkspaceID, target.ItemID, false)
	if err != nil {
		return drive.PreviewDetails{}, s.publicFileError(clientIP, err)
	}
	if meta.Handler == "video" {
		if _, err := s.recheckPreviewGrant(ctx, token, unlock); err != nil {
			return drive.PreviewDetails{}, err
		}
	}
	return meta.PreviewDetails, nil
}

// OpenPublicPreviewContent streams the same content-inspected representation
// used in Drive, after authorizing the specific Share Link and its live file.
func (s *Service) OpenPublicPreviewContent(ctx context.Context, token, clientIP, unlock string) (*drive.Content, drive.PreviewDetails, error) {
	target, err := s.authorizePublicFile(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return nil, drive.PreviewDetails{}, err
	}
	content, meta, err := s.drive.OpenPreviewContent(ctx, target.WorkspaceID, target.ItemID, false)
	return content, meta.PreviewDetails, s.publicFileError(clientIP, err)
}

// OpenPublicThumbnail uses Drive's live-file check before any cache lookup.
func (s *Service) OpenPublicThumbnail(ctx context.Context, token, clientIP, unlock string) (*drive.Thumbnail, error) {
	return s.OpenPublicDerivedPreview(ctx, token, clientIP, unlock, drive.ThumbnailVariant, "")
}

// OpenPublicDerivedPreview validates the file and Share Link before returning a
// generated image or a retry response.
func (s *Service) OpenPublicDerivedPreview(ctx context.Context, token, clientIP, unlock string, variant drive.PreviewVariant, version string) (*drive.Thumbnail, error) {
	target, err := s.authorizePublicFile(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return nil, err
	}
	thumb, err := s.drive.OpenDerivedPreview(ctx, target.WorkspaceID, target.ItemID, false, variant, version)
	// Authorization may change while the worker runs, even if it has
	// returned an error. Recheck before disclosing any preview outcome.
	current, grantErr := s.recheckPreviewGrant(ctx, token, unlock)
	if grantErr != nil {
		return nil, grantErr
	}
	if err != nil {
		return nil, s.publicFileError(clientIP, err)
	}
	if thumb == nil {
		// A worker can outlast the HTTP wait. Recheck that the target is live
		// before reporting pending work.
		if _, err := s.drive.InspectLiveFile(ctx, current.WorkspaceID, current.ItemID); err != nil {
			return nil, s.publicFileError(clientIP, err)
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
