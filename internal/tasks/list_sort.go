package tasks

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

func sortListTaskRows(
	filtered []sqlcgen.Task,
	view string,
	hasDueRange bool,
	colIndex map[string]int,
	doneColID, today string,
	loc *time.Location,
	returnedParents map[string]string,
	effCol func(sqlcgen.Task) string,
) {
	switch {
	case view == "" && hasDueRange:
		slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
			if c := cmp.Compare(a.DueDate.String, b.DueDate.String); c != 0 {
				return c
			}
			if c := cmp.Compare(a.DueTime.String, b.DueTime.String); c != 0 {
				return c
			}
			if c := cmp.Compare(a.Position, b.Position); c != 0 {
				return c
			}
			return cmp.Compare(a.ID, b.ID)
		})
	case view == "board" || view == "":
		slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
			aCol := effCol(a)
			bCol := effCol(b)
			if c := cmp.Compare(colIndex[aCol], colIndex[bCol]); c != 0 {
				return c
			}
			if aCol == doneColID && bCol == doneColID {
				if c := cmp.Compare(b.CompletedAt.String, a.CompletedAt.String); c != 0 {
					return c
				}
				return cmp.Compare(b.ID, a.ID)
			}
			if view == "board" {
				aArr, aArrDate := FreshArrivalDate(a, today, loc)
				bArr, bArrDate := FreshArrivalDate(b, today, loc)
				if aArr != bArr {
					if aArr {
						return -1
					}
					return 1
				}
				if aArr && aArrDate != bArrDate {
					return cmp.Compare(bArrDate, aArrDate)
				}
			}
			if c := cmp.Compare(a.Position, b.Position); c != 0 {
				return c
			}
			return cmp.Compare(a.ID, b.ID)
		})
	case view == "today":
		slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
			_, aParentRet := isSubtaskOfReturnedParent(a, returnedParents)
			_, bParentRet := isSubtaskOfReturnedParent(b, returnedParents)
			aDone := !IsTaskEffectivelyOpen(a, today) && !aParentRet
			bDone := !IsTaskEffectivelyOpen(b, today) && !bParentRet
			if aDone != bDone {
				if aDone {
					return 1
				}
				return -1
			}
			if aDone {
				if c := cmp.Compare(b.CompletedAt.String, a.CompletedAt.String); c != 0 {
					return c
				}
				return cmp.Compare(b.ID, a.ID)
			}
			if c := cmp.Compare(a.DueDate.String, b.DueDate.String); c != 0 {
				return c
			}
			if c := cmp.Compare(a.DueTime.String, b.DueTime.String); c != 0 {
				return c
			}
			if c := cmp.Compare(a.Position, b.Position); c != 0 {
				return c
			}
			return cmp.Compare(a.ID, b.ID)
		})
	case view == "upcoming":
		slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
			aShow := EffectiveShowDate(a, today)
			bShow := EffectiveShowDate(b, today)
			if c := cmp.Compare(aShow, bShow); c != 0 {
				return c
			}
			if a.DueDate.Valid != b.DueDate.Valid {
				if a.DueDate.Valid {
					return -1
				}
				return 1
			}
			if c := cmp.Compare(a.DueDate.String, b.DueDate.String); c != 0 {
				return c
			}
			if c := cmp.Compare(a.DueTime.String, b.DueTime.String); c != 0 {
				return c
			}
			if c := cmp.Compare(a.Position, b.Position); c != 0 {
				return c
			}
			return cmp.Compare(a.ID, b.ID)
		})
	case view == "archive":
		slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
			if c := cmp.Compare(archiveSortKey(b), archiveSortKey(a)); c != 0 {
				return c
			}
			if c := cmp.Compare(b.ArchivedAt.String, a.ArchivedAt.String); c != 0 {
				return c
			}
			return cmp.Compare(b.ID, a.ID)
		})
	case view == "trash":
		slices.SortFunc(filtered, func(a, b sqlcgen.Task) int {
			if c := cmp.Compare(b.DeletedAt.String, a.DeletedAt.String); c != 0 {
				return c
			}
			return cmp.Compare(b.ID, a.ID)
		})
	}
}

func seekListTaskCursor(filtered []sqlcgen.Task, cursor pagination.Cursor, view string) int {
	if cursor.ID == "" {
		return 0
	}
	if idx := slices.IndexFunc(filtered, func(r sqlcgen.Task) bool { return r.ID == cursor.ID }); idx >= 0 {
		return idx + 1
	}
	if view != "archive" && view != "trash" {
		return 0
	}
	// If the anchor item was restored/purged between pages, seek past its sort key.
	cursorPrimary, cursorSecondary, _ := strings.Cut(cursor.Timestamp, "|")
	for i, r := range filtered {
		if view == "archive" {
			rk := archiveSortKey(r)
			ra := r.ArchivedAt.String
			if rk < cursorPrimary ||
				(rk == cursorPrimary && ra < cursorSecondary) ||
				(rk == cursorPrimary && ra == cursorSecondary && r.ID < cursor.ID) {
				return i
			}
		} else {
			rd := r.DeletedAt.String
			if rd < cursorPrimary || (rd == cursorPrimary && r.ID < cursor.ID) {
				return i
			}
		}
	}
	return len(filtered)
}

func buildListTaskCursor(view string) func(TaskResource) pagination.Cursor {
	return func(t TaskResource) pagination.Cursor {
		var key string
		switch view {
		case "archive":
			var primary, secondary string
			if t.ArchivedAt != nil {
				secondary = db.FormatTime(*t.ArchivedAt)
			}
			if t.CompletedAt != nil {
				primary = db.FormatTime(*t.CompletedAt)
			} else {
				primary = secondary
			}
			if primary != "" {
				key = primary + "|" + secondary
			}
		case "trash":
			if t.DeletedAt != nil {
				key = db.FormatTime(*t.DeletedAt)
			}
		default:
			key = t.Position
		}
		if key == "" {
			key = t.UpdatedAt.Format(db.TimestampFormat)
		}
		return pagination.Cursor{Timestamp: key, ID: t.ID}
	}
}
