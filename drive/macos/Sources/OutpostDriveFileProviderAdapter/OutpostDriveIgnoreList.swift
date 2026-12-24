import Foundation

/// Create-only ignore list for Outpost Drive on macOS (ADR-0039 / Spec #1345).
///
/// Matches Outpost's canonical cross-OS ignore list (`drive/crates/outpost-drive-core/src/ignore.rs`)
/// plus macOS AppleDouble files (`._*`):
/// - OS/app junk: `.DS_Store`, `._*`, `desktop.ini`, `Thumbs.db`, `.directory`,
///   and Wave 1 cross-OS parity sentinels `.stfolder` and `.outpost-drive-status.json`.
/// - Editor lock/swap/backup files: `.~lock.*#`, `*.swp`, `*.swo`, `*~`, `#*#`.
/// - Git metadata folders: `.git` (at any depth, while still syncing `.gitignore`,
///   `.gitattributes`, `.gitmodules`, `.gitkeep`, and ordinary dotfiles like `Notes/.obsidian/`).
///
/// IMPORTANT CONTRACT:
/// - Consult this matcher **strictly in `createItem`** for brand-new, never-synced
///   files/folders so `fileproviderd` keeps them locally (`NSFileProviderError.excludedFromSync`)
///   without uploading ignored files.
/// - **NEVER** consult this matcher or return `excludedFromSync` in `modifyItem` on
///   already-synced items: macOS follows `excludedFromSync` on a synced item with `deleteItem`,
///   which would Trash the file and revoke its `Share Link`s during backup-by-rename saves
///   (`x.md` -> `x.md~`).
public enum OutpostDriveIgnoreList {
  /// Returns `true` if a single newly created filename or directory name should be
  /// excluded from sync (`NSFileProviderError.excludedFromSync`) on `createItem`.
  public static func shouldExcludeOnCreate(filename: String) -> Bool {
    guard !filename.isEmpty else { return false }

    if filename == ".git"
      || filename == ".stfolder"
      || filename == ".outpost-drive-status.json"
      || filename == ".directory"
    {
      return true
    }

    let lowered = filename.lowercased()
    if lowered == ".ds_store"
      || lowered == "desktop.ini"
      || lowered == "thumbs.db"
    {
      return true
    }

    // macOS AppleDouble resource-fork companion files (`._*`).
    if filename.hasPrefix("._") {
      return true
    }

    // LibreOffice lock files (`.~lock.*#`).
    if filename.hasPrefix(".~lock.")
      && filename.hasSuffix("#")
      && filename.count >= ".~lock.#".count
    {
      return true
    }

    // Editor swap and backup files (`*.swp`, `*.swo`, `*~`).
    if filename.hasSuffix(".swp")
      || filename.hasSuffix(".swo")
      || filename.hasSuffix("~")
    {
      return true
    }

    // Emacs autosave files (`#*#`, minimum length 2 so a single `#` is not ignored).
    if filename.count >= 2 && filename.hasPrefix("#") && filename.hasSuffix("#") {
      return true
    }

    return false
  }

  /// Returns `true` if any path segment matches the create-only ignore list.
  public static func shouldExcludePathOnCreate(_ path: String) -> Bool {
    for rawSegment in path.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
      let segment = String(rawSegment)
      if segment.isEmpty || segment == "." {
        continue
      }
      if shouldExcludeOnCreate(filename: segment) {
        return true
      }
    }
    return false
  }
}
