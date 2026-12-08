# Notes metadata

Notes Properties edits go through the same CodeMirror buffer and conditional save as Raw and Styled edits. The Properties form replaces scalar tokens in place, including supported scalar entries in block and flow lists. It supports text, numbers, and booleans, plus adding a text property to a top-level mapping. Raw YAML handles complex values, list structure, and malformed frontmatter. Outline uses the open buffer so jumps work before autosave.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/notes/tags` | Pages through normalized tag paths and distinct Note counts in the authenticated Workspace. Supports `sort=name` (default alphabetical path) and `sort=count` (most-used descending, tie-broken alphabetically by path with a composite `(count, path)` cursor). A note tagged `garden/herbs` contributes once to `garden`, even if it also has `garden/trees`. |
| `GET /api/v1/notes?tag=garden` | Accepts repeatable `tag` parameters (up to 20) with OR semantics, matching each specified path and its descendants. Use the same tag set, folder, and sort on subsequent cursor pages. |
| `GET /api/v1/notes/{id}/metadata` | Returns indexed title, headings with one-based source line numbers, explicit tags, and aliases for an eligible Note. The title uses YAML `title` or falls back to the filename stem. The editor title still controls the filename. |

## Reuse in Links (#73) and Notes Search (#83)

- `internal/notemeta.Parse` returns parsed metadata, a Markdown AST over the body, and the body's byte offset in the original file. Reuse the parser when extracting references or plain text. AST offsets are relative to `Document.Body`. Add `Document.BodyOffset` for exact source patches and keep the conditional save guard.
- `eligible_notes` derives membership from the current canonical Drive item and active Note Folder, keyed by Workspace and the shared `itm_` ID. Query `indexed_note_metadata` to read only eligible, current-version metadata with the current path and owning folder. The `headings`, `tags`, and `aliases` columns contain JSON arrays. `note_tag_paths` provides exact and ancestor membership per Note. Join it to the current metadata view on both Workspace and item ID.
- `writeNoteMetadataTx` is the per-Note projection seam for saves and reconciliation. It commits parsed fields and tag memberships together. Extend the transaction for derived references or FTS rows. Reconcile eligibility on changes to Folder membership, including moves with unchanged content. Resolve current paths and filename titles through the canonical joins.
- Local writes project edited content in the canonical transaction. Scans and Note Folder registration backfill stale or missing metadata in bounded batches, with storage reads outside the SQLite writer lock. S3 reads also release the Workspace lock and validate the Storage Backend and observed content version before publishing. Matched moves can reuse the projection by content version. Files over 2 MiB or with invalid UTF-8 contribute filename metadata. A version that changes during a read is retried on a later scan.
- Drive item changes invalidate Notes navigation. Background metadata commits also emit a thin Workspace-scoped `item.changed` signal for `notes/note_metadata`, so clients can reload tags after parsing completes.

## Notes search

`GET /api/v1/notes/search` searches titles, filenames, headings, tags, aliases,
paths, top-level property names and scalar values, and Markdown text.
Use `q` for prefix- and accent-insensitive terms,
quoted phrases, and `-exclusions`. Use repeatable `tag` query parameters (up to 20, OR semantics) to match any selected tag or its descendants,
or `folder_id` for a Drive folder subtree. The query also accepts
`tag:garden -tag:garden/trees folder:"Field Notes"` (typed `tag:` operators inside `q` use AND semantics). The same filters and
sort apply when following `next_cursor`.

Use a standalone expression such as `status = draft` to match a property
name and a complete scalar value, including individual scalar list entries.
Equality ignores case and surrounding whitespace. Double quotes may enclose
a value, as in `status = "in progress"`. Use the folder and tag controls or
the independent `folder_id` and `tag` API parameters to narrow a property
search. Within `q`, everything after the equals sign is the property value.
Nested values and body text do not participate in property filters. The Properties editor suggests existing
names from `GET /api/v1/notes/property-suggestions?q=sta`, preserving their
spelling and allowing custom names.

Search joins the current Notes metadata and the canonical Workspace in
addition to matching the authenticated Workspace's token inside FTS5. Only
active, visible Markdown in the Workspace Notes tree appears. Excerpts are
plain text with Unicode code point offsets. The index stores up to 256 KiB of
normalized Markdown text per Note. Drive still searches the Note's filename
and path.

Local edits and verified staged S3 writes publish search projections with
the canonical Drive and Notes metadata. Existing reconciliation reads
external edits and backfills earlier metadata in bounded batches. Matched
moves reuse the indexed body and update path and filename in SQLite.
Unregistering a Note Folder removes its projections and keeps the files.

## Wikilinks and related Notes

The Styled editor follows resolved wikilinks and creates missing Notes on click when the destination is writable. A bare new name creates a Note beside the referring Note. A qualified name uses an existing folder, checking the current Note Folder before a Workspace-relative path. An ambiguous target needs a more specific path. Completion works in Styled and Raw modes and inserts the shortest path that resolves back to the selected Note. It can insert a YAML alias as the display label and suggest headings after `#`.

| Route | Behavior |
| --- | --- |
| `GET /api/v1/notes/{id}/wikilink?target=Note%23Heading` | Resolve a wikilink using the referring Note's folder and Workspace. Returns a resolved, missing, or ambiguous result and the indexed heading line when available. |
| `GET /api/v1/notes/{id}/wikilink-suggestions?q=Note` | Suggest up to 20 Note targets or headings, including paths to distinguish matching names. |
| `POST /api/v1/notes/{id}/wikilink` | Create a blank Note for a missing target. Rechecks resolution during the normal Drive mutation and uses create-only storage semantics. |
| `GET /api/v1/notes/{id}/related` | Return linked backlinks with source line excerpts and outgoing links with resolved destinations where available. Each list returns up to 100 occurrences and reports truncation. |

### Link index seam for incoming updates (#74)

- `notemeta.Document.References()` extracts wikilinks, Obsidian embeds, relative Markdown links and images, and reference-style Markdown links. Each occurrence carries a one-based source line and an optional half-open byte span covering the encoded path alone. Offsets include the BOM and frontmatter. Multiple uses of a Markdown reference can share the same definition span. A span of `-1, -1` is unsuitable for an edit.
- `writeNoteMetadataTx` publishes the occurrence rows and their source content version in the same transaction as the metadata, tag, and search projections. Local and S3 writes use that seam. Reconciliation backfills existing Notes and updates the projection after observed external edits. The projection uses the 2 MiB metadata input limit and keeps up to 4,096 bounded references per Note.
- `IncomingNoteReferencesTx(ctx, q, workspaceID, targetID, visit)` takes a Workspace-scoped transaction snapshot and yields matching occurrences for a Note or attachment. Call it before mutating canonical paths. It returns the source Note identity and path, content version, syntax, fragment, label, and byte span through `IndexedNoteReference`. Fragment-only self references need no path update.
- Resolution uses current folder membership and item paths even when an unchanged source keeps its existing projection. Collect matches before a move, deduplicate shared definition spans, validate the live source and version, and use the existing conditional write path for each source. Reconciliation updates resolution after external moves through the same canonical joins.
- Migration `00019_note_links.sql` follows `00017` from #116 and `00018` from #83. The Notes backfill checks the link and search projections together. Both use the same parsed document and staged S3 bytes.

### Automatic link updates

Outpost updates indexed incoming links when a User moves or renames a Note
or attachment in Notes or Drive. Notes Settings exposes **Auto-update
internal links on rename/move**. The preference defaults to on and is saved
per User as `notes_auto_update_links`. External storage reconciliation
updates the index without changing source files.

The rewrite uses the targets resolved before the move and checks the new
paths after publication. It patches only destination path spans, preserving
fragments, aliases, labels, optional titles, and all other bytes. Repeated
uses of a Markdown reference definition count as separate links and share
one edit to the definition. References that still resolve to their original
items keep their existing spelling.

Each source is checked against the indexed version before patching. S3
publication uses the object's ETag in `If-Match`. Local storage atomically
exchanges the staged Note with the live directory entry and verifies the
displaced file. Filesystems that cannot exchange entries safely skip the
rewrite. When an external edit wins, the move stays in place and the
conflicting links are counted as skipped.

Before a durable S3 move or rename takes its link snapshot, it refreshes
eligible Notes whose observed version is newer than their index. If a
recognizable source cannot be refreshed safely, its prior references can
contribute skipped counts while the source bytes stay untouched.

Local Drive mutations and inline Note renames return `link_updates` when
there are updated or skipped occurrences. Durable S3 Drive moves and renames
report the same summary in job progress and Activity & Uploads. An inline
rename that rewrites the renamed Note's own body also returns the committed
`content` and its new ETag.

A rooted wikilink such as `[[/Notes/Manual]]` can address an extensionless
attachment when no Note matches the path. Local exchange staging uses a
hidden sibling file. An interruption can leave the displaced bytes in that
file. If a second editor races restoration, the displaced version is
preserved as a sibling named `(link update recovery <uuid>)` when possible.

When an S3 batch ends after publishing only part of its selection, the
job reports updates for the published items. A manual retry retains the
remaining references and validates their source versions again.
