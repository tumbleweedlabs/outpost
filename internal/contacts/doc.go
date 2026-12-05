// Package contacts owns canonical vCard parsing, projection, patching, merging,
// import/export, and the stateful Contacts Service (Address Books, Contacts,
// Contact Groups, bulk operations, FTS5 search, workspace change recording,
// and asynchronous vCard import jobs).
//
// Import discipline: internal/contacts must NEVER import internal/auth,
// internal/shares, internal/httpapi, internal/mail, internal/drive,
// internal/calendar, internal/providersync, internal/jobs, internal/mailer, or
// internal/settings. internal/auth imports internal/contacts for profile photo
// validation (and forbids transitive imports of drive, jobs, mailer, and
// settings), and internal/providersync imports internal/contacts for vCard
// helpers, so this boundary keeps the dependency graph strictly acyclic.
//
// SQLite scalar function registration: importing internal/contacts registers
// the outpost_contact_search_fields and outpost_contact_has_embedded_photo
// callbacks with internal/db via init(). Any binary or test that queries
// contact_search_source, runs contact list queries, or migrates a database
// already containing contacts must link internal/contacts (matching
// internal/calendar's outpost_calendar_search_documents registration).
package contacts
