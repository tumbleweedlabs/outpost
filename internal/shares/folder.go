package shares

import (
	"context"
	"io"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

func (r ResolvedPublic) location(relative string) drive.SharedLocation {
	return drive.SharedLocation{WorkspaceID: r.WorkspaceID, FolderID: r.ItemID, Path: relative}
}

func (s *Service) ListPublicFolder(ctx context.Context, token, clientIP, unlock, relative, filter, cursor string, limit int) (pagination.Page[drive.SharedEntry], error) {
	var empty pagination.Page[drive.SharedEntry]
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, shareRequest)
	if err != nil {
		return empty, err
	}
	if target.Share.Kind != "folder" {
		return empty, ErrUnavailable
	}
	page, err := s.drive.ListSharedFolder(ctx, target.location(relative), filter, cursor, limit)
	return page, s.publicItemError(target, clientIP, err)
}

func (s *Service) openPublicFile(ctx context.Context, target ResolvedPublic, relative string) (*drive.Content, error) {
	if target.Share.Kind == "folder" {
		return s.drive.OpenSharedContent(ctx, target.location(relative))
	}
	if relative != "" {
		return nil, ErrUnavailable
	}
	return s.drive.OpenContent(ctx, target.WorkspaceID, target.ItemID)
}

func (s *Service) publicItemError(target ResolvedPublic, clientIP string, err error) error {
	if target.Share.Kind != "folder" {
		return s.publicFileError(clientIP, err)
	}
	if isLiveMissingError(err) {
		return ErrUnavailable
	}
	return err
}

// PublicArchive holds one of the Instance's public ZIP slots until Close.
type PublicArchive struct {
	Name      string
	ShareID   string
	archive   *drive.Archive
	authorize func(context.Context) error
	release   func()
}

func (a *PublicArchive) Close() {
	_ = a.archive.Close()
	a.release()
}

func (a *PublicArchive) Write(ctx context.Context, w io.Writer) error {
	return a.archive.WriteAuthorized(ctx, w, a.authorize)
}

func (s *Service) PreparePublicArchive(ctx context.Context, token, clientIP, unlock, relative string) (*PublicArchive, error) {
	authorizedAt := s.clock.Now()
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, shareRequest)
	if err != nil {
		return nil, err
	}
	if target.Share.Kind != "folder" {
		return nil, ErrUnavailable
	}
	release, err := s.limiter.reserveArchive(clientIP)
	if err != nil {
		return nil, err
	}
	archive, name, err := s.drive.PrepareSharedArchive(ctx, target.location(relative), s.cfgFn())
	if err != nil {
		release()
		return nil, s.publicItemError(target, clientIP, err)
	}
	authorize := func(ctx context.Context) error {
		current, err := s.lookupPublic(ctx, token)
		if err != nil {
			return err
		}
		if current.PasswordProtected && !s.validUnlockAt(current, unlock, authorizedAt) {
			return ErrLocked
		}
		return nil
	}
	if err := authorize(ctx); err != nil {
		_ = archive.Close()
		release()
		return nil, err
	}
	return &PublicArchive{Name: name, ShareID: target.ShareID, archive: archive, authorize: authorize, release: release}, nil
}

func (s *Service) ResolvePublicReference(ctx context.Context, token, clientIP, unlock, note, name string, embed bool) (string, error) {
	target, err := s.authorizePublic(ctx, token, clientIP, unlock, previewStreamRequest)
	if err != nil {
		return "", err
	}
	if target.Share.Kind != "folder" {
		return "", ErrUnavailable
	}
	relative, err := s.drive.ResolveSharedReference(ctx, target.location(note), name, embed)
	return relative, s.publicItemError(target, clientIP, err)
}
