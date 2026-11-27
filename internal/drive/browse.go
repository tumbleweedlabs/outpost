package drive

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// Item exposes only Workspace-relative metadata from the local index.
type Item struct {
	ID         string     `json:"id" doc:"Stable type-prefixed Drive item ID."`
	ParentID   string     `json:"parent_id,omitempty" doc:"Parent folder ID. Omitted for items at the root."`
	Name       string     `json:"name"`
	Kind       string     `json:"kind" enum:"folder,file"`
	SizeBytes  int64      `json:"size_bytes"`
	ModifiedAt *time.Time `json:"modified_at,omitempty"`
}

type Breadcrumb struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type Listing struct {
	pagination.Page[Item]
	Breadcrumbs []Breadcrumb `json:"breadcrumbs" doc:"Folders from the root's first descendant to the current folder."`
}

func itemView(row sqlcgen.DriveItem) Item {
	item := Item{ID: row.ID, ParentID: row.ParentID, Name: row.Name, Kind: row.Kind, SizeBytes: row.SizeBytes}
	if row.Kind == "file" {
		modified := time.Unix(0, row.ModifiedNs).UTC()
		item.ModifiedAt = &modified
	}
	return item
}

func findVisibleItem(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) (sqlcgen.DriveItem, error) {
	if _, err := id.Parse(id.PrefixItem, itemID); err != nil {
		return sqlcgen.DriveItem{}, ErrNotFound
	}
	row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{WorkspaceID: workspaceID, ID: itemID})
	if errors.Is(err, sql.ErrNoRows) {
		return row, ErrNotFound
	}
	return row, err
}

func (s *Service) Get(ctx context.Context, workspaceID, itemID string) (Item, error) {
	if _, failed := s.unavailable.Load(workspaceID); failed {
		return Item{}, ErrUnavailable
	}
	row, err := findVisibleItem(ctx, s.store.Queries(), workspaceID, itemID)
	return itemView(row), err
}

func (s *Service) List(ctx context.Context, workspaceID, parentID string, foldersOnly bool, rawCursor string, limit int) (Listing, error) {
	var listing Listing
	if _, failed := s.unavailable.Load(workspaceID); failed {
		return listing, ErrUnavailable
	}
	size, err := pagination.NormalizeLimit(limit)
	if err != nil {
		return listing, err
	}

	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		crumbs, err := breadcrumbs(ctx, q, workspaceID, parentID)
		if err != nil {
			return err
		}

		// Bind the keyset to the current collection. The cursor carries the
		// sort key so it still advances when the anchor item is deleted.
		scope := workspaceID + ":" + parentID + ":" + strconv.FormatBool(foldersOnly) + ":"
		var sortKey, anchorID string
		if rawCursor != "" {
			cursor, err := pagination.DecodeCursor(rawCursor)
			if err != nil {
				return err
			}
			var ok bool
			sortKey, ok = strings.CutPrefix(cursor.Timestamp, scope)
			if !ok || sortKey == "" || sortKey[0] != '0' && sortKey[0] != '1' {
				return pagination.ErrInvalidCursor
			}
			if _, err := id.Parse(id.PrefixItem, cursor.ID); err != nil {
				return pagination.ErrInvalidCursor
			}
			anchorID = cursor.ID
		}
		rows, err := q.ListDriveChildren(ctx, sqlcgen.ListDriveChildrenParams{
			WorkspaceID: workspaceID, ParentID: parentID, FoldersOnly: foldersOnly,
			AfterSortKey: sql.NullString{String: sortKey, Valid: true},
			AfterItemID:  sql.NullString{String: anchorID, Valid: true}, PageSize: int64(size + 1),
		})
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, size, func(row sqlcgen.DriveItem) pagination.Cursor {
			return pagination.Cursor{Timestamp: scope + row.SortKey.String, ID: row.ID}
		})
		if err != nil {
			return err
		}
		listing.Items = make([]Item, 0, len(page.Items))
		for _, row := range page.Items {
			listing.Items = append(listing.Items, itemView(row))
		}
		listing.NextCursor, listing.HasMore, listing.Breadcrumbs = page.NextCursor, page.HasMore, crumbs
		return nil
	})
	return listing, err
}

func breadcrumbs(ctx context.Context, q *sqlcgen.Queries, workspaceID, folderID string) ([]Breadcrumb, error) {
	crumbs := make([]Breadcrumb, 0)
	for folderID != "" {
		row, err := findVisibleItem(ctx, q, workspaceID, folderID)
		if err != nil {
			return nil, err
		}
		if row.Kind != "folder" {
			return nil, ErrNotFound
		}
		crumbs = append(crumbs, Breadcrumb{ID: row.ID, Name: row.Name})
		folderID = row.ParentID
	}
	for left, right := 0, len(crumbs)-1; left < right; left, right = left+1, right-1 {
		crumbs[left], crumbs[right] = crumbs[right], crumbs[left]
	}
	return crumbs, nil
}
