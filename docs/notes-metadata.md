# Notes metadata

Notes Properties edits go through the same CodeMirror buffer and conditional save as Raw and Styled edits. The Properties form replaces scalar tokens in place, including supported scalar entries in block and flow lists. It supports text, numbers, and booleans, plus adding a text property to a top-level mapping. Raw YAML handles complex values, list structure, and malformed frontmatter. Outline uses the open buffer so jumps work before autosave.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/notes/tags` | Pages through normalized tag paths and distinct Note counts in the authenticated Workspace. A note tagged `garden/herbs` contributes once to `garden`, even if it also has `garden/trees`. |
| `GET /api/v1/notes?tag=garden` | Matches the selected path and its descendants. Use the same tag, folder, and sort on subsequent cursor pages. |
| `GET /api/v1/notes/{id}/metadata` | Returns indexed title, headings with one-based source line numbers, explicit tags, and aliases for an eligible Note. The title uses YAML `title` or falls back to the filename stem. The editor title still controls the filename. |

## Reuse in Links (#73) and Notes Search (#83)

- `internal/notemeta.Parse` returns parsed metadata, a Markdown AST over the body, and the body's byte offset in the original file. Reuse the parser when extracting references or plain text. AST offsets are relative to `Document.Body`. Add `Document.BodyOffset` for exact source patches and keep the conditional save guard.
- `eligible_notes` derives membership from the current canonical Drive item and active Note Folder, keyed by Workspace and the shared `itm_` ID. Query `indexed_note_metadata` to read only eligible, current-version metadata with the current path and owning folder. The `headings`, `tags`, and `aliases` columns contain JSON arrays. `note_tag_paths` provides exact and ancestor membership per Note. Join it to the current metadata view on both Workspace and item ID.
- `writeNoteMetadataTx` is the per-Note projection seam for saves and reconciliation. It commits parsed fields and tag memberships together. Extend the transaction for derived references or FTS rows. Reconcile eligibility on changes to Folder membership, including moves with unchanged content. Resolve current paths and filename titles through the canonical joins.
- Local writes project edited content in the canonical transaction. Scans and Note Folder registration backfill stale or missing metadata in bounded batches, with storage reads outside the SQLite writer lock. S3 reads also release the Workspace lock and validate the Storage Backend and observed content version before publishing. Matched moves can reuse the projection by content version. Files over 2 MiB or with invalid UTF-8 contribute filename metadata. A version that changes during a read is retried on a later scan.
- Drive item changes invalidate Notes navigation. Background metadata commits also emit a thin Workspace-scoped `item.changed` signal for `notes/note_metadata`, so clients can reload tags after parsing completes.
