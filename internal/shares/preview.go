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
	return meta.PreviewDetails, s.publicFileError(clientIP, err)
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
	target, err := s.authorizePublicFile(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return nil, err
	}
	thumb, err := s.drive.OpenThumbnail(ctx, target.WorkspaceID, target.ItemID, false)
	if err != nil {
		return nil, s.publicFileError(clientIP, err)
	}
	// A request can wait for generation. Recheck policy and the unlock grant
	// before returning bytes or telling the recipient to retry.
	current, err := s.lookupPublic(ctx, token)
	if err != nil {
		return nil, err
	}
	if thumb == nil {
		// The worker wait may have elapsed before Drive could recheck the
		// file. Do not report pending work for a target that disappeared.
		if _, err := s.drive.InspectLiveFile(ctx, current.WorkspaceID, current.ItemID); err != nil {
			return nil, s.publicFileError(clientIP, err)
		}
	}
	if current.PasswordProtected && !s.validUnlock(current, unlock) {
		return nil, ErrLocked
	}
	return thumb, nil
}
