# Verified iOS 27.2.1 CardDAV Group Fixtures (#682)

These scrubbed synthetic fixtures capture the exact vCard 3.0 shapes verified against a real iPhone running iOS 27.2.1 synced over CardDAV with Outpost:

- **`ios_person_bare_upper.vcf`**: Person card created by iOS 27.2.1 — emits a **bare** `UID:<UPPERCASE-UUID>` (no `urn:uuid:` prefix).
- **`ios_group_put_matching.vcf`**: Existing Outpost group card (`UID:cgr_<uuid>`) updated via CardDAV `PUT` by iOS 27.2.1 — emits `X-ADDRESSBOOKSERVER-KIND:group` and `X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:<exact-raw-person-UID>` preserving the person card's exact bare UID casing. iOS strips `urn:uuid:` from `X-ADDRESSBOOKSERVER-MEMBER` and matches against the person card's raw `UID`.
- **`ios_person_urn_uuid_legacy.vcf`**: Legacy Outpost person card emitting `UID:urn:uuid:<lowercase-uuid>`. Because iOS strips `urn:uuid:` from group member references and looks for a bare `<uuid>`, person cards carrying `UID:urn:uuid:...` never match on iOS (groups display `0` members).
- **`ios_person_non_uuid.vcf`**: Imported person card with an opaque non-UUID `UID:imp-person-1` (preserved losslessly; Apple-style groups reference it as `X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:imp-person-1`).
- **`ios_group_put_new_empty.vcf`**: Empty new List created by iOS 27.2.1 (bare uppercase UUID `UID`, `N:<name>`, `FN:<name>`, `X-ADDRESSBOOKSERVER-KIND:group`).
