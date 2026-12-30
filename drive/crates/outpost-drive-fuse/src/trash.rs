//! FreeDesktop `.Trash-$UID` path classification re-exported from `outpost-drive-core::trash`
//! (Ticket #1293, #1634).

pub use outpost_drive_core::trash::{
    classify_trash_path, is_trash_files_entry, is_trash_path, is_trash_root_name, TrashPathKind,
};
