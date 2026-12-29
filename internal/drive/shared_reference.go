package drive

import (
	"context"
	"errors"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const maxSharedReferenceCandidates = 32

// ResolveSharedReference resolves a bare wikilink within a live shared folder.
// Prefer the Note's own directory, then a unique matching file in the subtree.
func (s *Service) ResolveSharedReference(ctx context.Context, source SharedLocation, name string, embed bool) (string, error) {
	if strings.ContainsRune(name, '/') || !shareablePath(name) {
		return "", ErrNotFound
	}
	s.TouchWorkspace(source.WorkspaceID)
	unlock := s.lockWorkspace(source.WorkspaceID)
	defer unlock()
	a, root, note, err := s.sharedStorage(ctx, source)
	if err != nil {
		return "", err
	}
	defer func() { _ = a.Close() }()
	if ext := strings.ToLower(path.Ext(note.Name)); ext != ".md" && ext != ".markdown" {
		return "", ErrNotFound
	}
	content, err := a.openSharedFile(ctx, root, note, source.Path)
	if err != nil {
		return "", err
	}
	_ = content.Reader.Close()

	params := sqlcgen.ListSharedReferenceCandidatesParams{
		Workspace: source.WorkspaceID, ChildStart: root.RelPath + "/", ChildEnd: root.RelPath + "0",
		SourceParent: note.ParentID, TargetName: name, PageSize: maxSharedReferenceCandidates + 1,
	}
	ext := strings.ToLower(path.Ext(name))
	if !embed && ext != ".md" && ext != ".markdown" {
		params.MarkdownName, params.AlternateMarkdownName = name+".md", name+".markdown"
	}
	candidates, err := s.store.Queries().ListSharedReferenceCandidates(ctx, params)
	if err != nil {
		return "", err
	}
	var selected string
	var sameParent bool
	for i, candidate := range candidates {
		row := candidate.DriveItem
		local := candidate.SameParent
		if selected != "" && sameParent && !local {
			return selected, nil
		}
		if i == maxSharedReferenceCandidates {
			// Keep live checks bounded and refuse to choose across unverified duplicates.
			return "", ErrNotFound
		}
		relative, inside := strings.CutPrefix(row.RelPath, root.RelPath+"/")
		if !inside || !shareablePath(relative) {
			continue
		}
		file, err := a.openSharedFile(ctx, root, row, relative)
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrUnsafePath) {
			continue
		}
		if err != nil {
			return "", err
		}
		_ = file.Reader.Close()
		if selected != "" {
			return "", ErrNotFound // More than one live match at the same priority.
		}
		selected, sameParent = relative, local
	}
	if selected == "" {
		return "", ErrNotFound
	}
	return selected, nil
}
