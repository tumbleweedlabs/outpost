package sqlcgen

// DB exposes the underlying DBTX (connection or transaction) for dynamic
// queries such as SQLite FTS5 that sqlc cannot typecheck directly.
func (q *Queries) DB() DBTX {
	return q.db
}
