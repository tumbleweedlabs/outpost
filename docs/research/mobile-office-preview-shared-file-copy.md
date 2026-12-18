# Research: iOS system Office previews, and sharing one stored file copy between the app and its Files extension

**Tracking issue:** [#997](https://github.com/tumbleweedlabs/outpost/issues/997)
**Builds on:** `docs/research/mobile-files-provider.md` on branch `research/mobile-files-provider` ([#989](https://github.com/tumbleweedlabs/outpost/issues/989)). This file only fills the two gaps that research left open.
**Status:** Complete from primary sources. Nothing here was tested on a device; the "Not verified" lists say exactly what still needs a device.
**Checked:** 2026-12-18, against Apple's web documentation, the File Provider headers in the iOS 27.2 SDK that ships with Xcode, and Android's web documentation.

How to read the labels:

- **Documented** means Apple or Android says it in their own documentation, SDK headers, or support pages, and the sentence is linked or quoted.
- **Not documented** means I looked in those places and found nothing.
- **Not verified** means it can only be settled by running it on a device.

No developer-forum observation made it into this file. The one Apple Developer Forums thread that looked relevant ([thread 710116](https://developer.apple.com/forums/thread/710116)) could not be read by an automated fetch, so nothing is taken from it.

---

## Short answers

1. **Office previews.** Apple documents that Quick Look previews "iWork documents", "Microsoft Office documents", RTF, PDF, images, text and CSV. It does not publish a list of file extensions for Quick Look, and it says the list "may change between operating system releases". The only Apple page that names extensions is an iPhone tech-specs page about Mail attachments, which lists `.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.pages`, `.numbers`, `.key`, `.rtf`. OpenDocument (`.odt`, `.ods`, `.odp`) appears in no Apple list. Apple documents no size limit, no fidelity guarantee, and nothing about password-protected files. The documented way to find out on a given device is `QLPreviewController.canPreview(_:)`.
2. **One stored copy, iOS.** No, not as one file. With `NSFileProviderReplicatedExtension` the system keeps its own copy in storage it manages: it "clones and unlinks" the file the extension hands back and "takes complete control over the local copy". But Apple documents the way to avoid paying for the bytes twice: the extension keeps its own copy and hands the system an APFS clone of it. A clone "occupies no additional space on disk". So the honest picture is two files that can share one set of disk blocks, each with its own lifetime. Whether the App Group container sits on the same volume as the system's storage on iOS (which cloning needs) is not documented.
3. **One stored copy, Android.** Yes. `openDocument` returns a file descriptor to a file the app owns. The system does not take a copy. The in-app offline file and the file the Files app opens can be the same file.

---

## 1. Which Office formats Quick Look renders on iOS

### 1.1 What Apple documents

**The supported kinds, by name only.** The [`QLPreviewController`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller) reference says:

> A `QLPreviewController` can display previews for many common file types, including the following: iWork documents; Microsoft Office documents; Rich text format, or RTF, documents; PDF files; Images; Text files with a uniform type identifier that conforms to the `public.text` type; Comma-separated values, or CSV, files; 3D models in the USDZ format

The [Quick Look framework overview](https://developer.apple.com/documentation/quicklook) repeats "iWork and Microsoft Office documents" and adds audio, video and Live Photos.

**The list is not fixed.** Both pages carry the same note:

> The list of supported common file types may change between operating system releases.

That is the only thing Apple says about iOS version differences. There is no per-version table.

**The one place Apple names extensions.** The [iPhone 11 Technical Specifications](https://support.apple.com/en-us/111865) page has a "Mail Attachment Support" section headed "Viewable document types":

> .jpg, .tiff, .gif (images); .doc and .docx (Microsoft Word); .htm and .html (web pages); .key (Keynote); .numbers (Numbers); .pages (Pages); .pdf (Preview and Adobe Acrobat); .ppt and .pptx (Microsoft PowerPoint); .txt (text); .rtf (rich text format); .vcf (contact information); .xls and .xlsx (Microsoft Excel); .zip; .ics; .usdz (USDZ Universal)

Two cautions about leaning on this page. It describes what Mail can show, and it does not say Mail uses Quick Look to do it. And newer tech-specs pages have dropped the section: the [iPhone 16 Tech Specs](https://support.apple.com/en-us/121029) page has no "Viewable document types" list.

**How to ask the device.** [`canPreview(_:)`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller/canpreview(_:)) "Returns a Boolean value that indicates whether the preview controller can display an item", and Apple says to use it every time:

> If the system can't display an item, but you still attempt to display it, a Quick Look preview controller displays a generic error. Always check whether you can display an item before choosing to do so.

**Other installed apps can add formats.** The same `QLPreviewController` note says "you can enable previews for your own file types by implementing your own preview extension", and the [framework overview](https://developer.apple.com/documentation/quicklook) describes those Quick Look preview extensions. So what a given phone can preview depends partly on which apps are installed. `canPreview(_:)` on one test phone does not prove the answer for every phone.

### 1.2 Format by format

| Format | Apple documents it? | Source |
| --- | --- | --- |
| `.docx`, `.xlsx`, `.pptx` | Yes, as "Microsoft Office documents" for Quick Look; by extension for Mail attachments | [`QLPreviewController`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller), [iPhone 11 tech specs](https://support.apple.com/en-us/111865) |
| `.doc`, `.xls`, `.ppt` (legacy) | By extension for Mail attachments only. The Quick Look pages say "Microsoft Office documents" without saying whether that includes the legacy binary formats | [iPhone 11 tech specs](https://support.apple.com/en-us/111865) |
| `.pages`, `.numbers`, `.key` | Yes, as "iWork documents" for Quick Look; by extension for Mail attachments | same two pages |
| `.rtf` | Yes, named on both pages | same two pages |
| `.csv` | Yes, named for Quick Look. Not in the Mail attachment list | [`QLPreviewController`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller) |
| `.odt`, `.ods`, `.odp` (OpenDocument) | No. Not named on any Apple page I found | none |

### 1.3 Limits

| Limit | What Apple documents |
| --- | --- |
| File size | Nothing. No maximum size is stated for `QLPreviewController` or any format. |
| Fidelity (fonts, macros, charts, pivot tables, tracked changes, animations) | Nothing specific. The framework overview only says Quick Look shows "a preview of common file types in your app that allows basic interactions" and points to "lower-level APIs" for anything more. |
| Password-protected Office or iWork files | Nothing. Neither the Quick Look reference nor the support pages I searched say whether a prompt appears or the preview fails. |
| A file it cannot show | "a Quick Look preview controller displays a generic error" ([`canPreview(_:)`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller/canpreview(_:))). |
| iOS version differences | Only the note that the list "may change between operating system releases". |

### 1.4 Not verified (needs a device)

- Whether `canPreview(_:)` returns true for `.odt`, `.ods`, `.odp` on current iOS with no third-party reader installed.
- Whether legacy `.doc`, `.xls`, `.ppt` still render in `QLPreviewController` on current iOS. Apple's only extension-level statement is the Mail attachment list on an older tech-specs page.
- What Quick Look does with a password-protected `.docx`, `.xlsx`, `.pptx`, `.pages`, `.numbers` or `.key`: a password prompt, a generic error, or a blank page. Also whether `canPreview(_:)` returns true for such a file, since it is documented as a check on the item and nothing says it opens the file.
- Any practical size ceiling: how large a spreadsheet or deck previews before Quick Look fails or is slow.
- How faithful the rendering is for real documents.
- The WWDC 2018 session [Quick Look Previews from the Ground Up](https://developer.apple.com/videos/play/wwdc2018/237/) may say more. Its page serves no transcript to an automated fetch, so I could not quote it and took nothing from it.

### 1.5 What this means for Drive on iOS

- Call `canPreview(_:)` for every file before offering a preview, and show Drive's own "can't preview this file, open it in another app" state when it returns false. Do not ship a hard-coded extension list as the gate, because Apple says the list changes between releases and other apps can extend it.
- Treat `.docx`, `.xlsx`, `.pptx`, iWork, `.rtf` and `.csv` as expected to work. Treat legacy Office and OpenDocument as "maybe", decided by `canPreview(_:)` at run time.
- A short device test (one file of each format, plus a password-protected one and a large one, on the oldest and newest supported iOS) would close every item in 1.4.

---

## 2. Can the app and its Files extension share one stored copy?

### 2.1 iOS: `NSFileProviderReplicatedExtension`

**The system keeps its own copy, in storage it manages.** The [Replicated File Provider extension](https://developer.apple.com/documentation/fileprovider/replicated-file-provider-extension) article opens with:

> When creating a replicated File Provider extension, the system takes responsibility for managing and storing the local copies of your documents and folders.

The App Group folder is the storage model of the older, non-replicated extension. [`documentStorageURL`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/documentstorageurl) is `<container URL>/File Provider Storage` inside "an app group container directory used by the `NSFileProviderExtension` extension", and the same page says of the replicated kind: "you don't need to use it when creating a file provider extension that adopts the `NSFileProviderReplicatedExtension` protocol."

**What `fetchContents` must return.** A URL to a regular file holding the item's bytes, plus the item's metadata. From the [`fetchContents(for:version:request:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension/fetchcontents(for:version:request:completionhandler:)) reference:

> After you call the completion handler, the system takes complete control over the local copy.

> The URL you pass to the completion handler must be on the same volume as the URL returned by the file provider manager's `temporaryDirectoryURL()` method, so that the system can clone it to provide the content for the dataless item.

("Dataless" is Apple's word for a file the system knows about but has not downloaded.)

**What the system does with that file.** The header comment on the same method in the iOS SDK (`FileProvider.framework/Headers/NSFileProviderReplicatedExtension.h`, section "File ownership") is the most exact statement Apple makes. It is not on the web, so it is quoted in full:

> The retrieved content at `fileContents` URL must be a regular file on the same volume as the user-visible URL. A suitable location can be retrieved using -[NSFileProviderManager temporaryDirectoryURLWithError:]. The system clones and unlinks the received fileContents. The extension should not mutate the corresponding file after calling the completion handler. If the extension wishes to keep a copy of the content, it must provide a clone of the that content as the URL passed to the completion handler.

The same comment says earlier: "The system takes ownership of the item and will move it out of the sandbox of the provider."

So, in order: the system makes an APFS clone of the returned file into its own storage, then deletes ("unlinks") the file the extension returned. The extension is told plainly that if it wants to keep the bytes, it keeps its own file and returns a clone of it.

[`temporaryDirectoryURL()`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/temporarydirectoryurl()) says the same from the other side: the temporary directory is "on the same volume as the user-visible URL so that the system can automatically clone or move files between the temporary URL and the user-visible URL."

**What a clone costs.** Apple's [About Apple File System](https://developer.apple.com/documentation/foundation/about-apple-file-system) article:

> A clone is a copy of a file or directory that occupies no additional space on disk. Clones let you make fast, power-efficient file copies on the same volume. The `copyItem(at:to:)` and `copyItem(atPath:toPath:)` methods of `FileManager` automatically create a clone for Apple File System volumes

> Modifications to the data are written elsewhere, and both files continue to share the unmodified blocks.

**Putting it together.** The documented pattern for "keep one set of bytes" is:

1. The extension (or the app) holds the file in the App Group container, where both processes can read it.
2. In `fetchContents`, the extension calls `FileManager.copyItem` from that file into `temporaryDirectoryURL()` and returns the copy. On one APFS volume that copy is a clone and takes no extra space.
3. The system clones the returned file into its own storage and deletes the temporary one.

The result is two files, the app's and the system's, that share disk blocks until one of them changes. It is not one file, and neither side controls the other's:

- If the user edits the file through Files, the system's copy diverges and the change comes back to the extension through `modifyItem`. The app's copy is unchanged until the app replaces it.
- If the system evicts its copy, the app's copy stays, and the space is only freed when both are gone. The reverse also holds.

**The one gap in that chain: is the App Group container on the same volume?** Cloning only works within one volume. Apple guarantees the temporary directory is on the right volume. It says nothing about the App Group container; for iOS, [`containerURL(forSecurityApplicationGroupIdentifier:)`](https://developer.apple.com/documentation/foundation/filemanager/containerurl(forsecurityapplicationgroupidentifier:)) says "the system makes no guarantee about the group directory's name or location in the file system." If the two were on different volumes, the `copyItem` in step 2 would still succeed but would write a full second copy. **Not documented, not verified.**

**Can the app read the system's copy instead of keeping its own?** There is an API for it, with heavy conditions, and it is not a sound base for "Available offline".

- [`getUserVisibleURL(for:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/getuservisibleurl(for:completionhandler:)) "Returns the user-visible URL for an item" and is listed as available from iOS 16.0.
- It does not download anything: "Calling this method marks the process so that accessing the URL won't materialize the item. Instead, any attempt to read or write to an unmaterialized item fails with a `EDEADLK` POSIX error." So the app can only read files the system already holds.
- The SDK header (`NSFileProviderManager.h`) adds the rules: the caller "must use file coordination (see NSFileCoordinator) if it wishes to read the content", "should not try to manipulate files in the user visible location", and must bracket access with `startAccessingSecurityScopedResource` / `stopAccessingSecurityScopedResource`.
- The header then says: "On iOS, for replicated domains, the extension process will never be granted access to the user visible location, this function will always fail with `NSFileReadNoPermissionError`." That sentence names only the extension process. Whether the call succeeds from the main app on iOS is implied by the wording but is **not stated and not verified**.
- The system can remove its copy at any time. The [synchronizing article](https://developer.apple.com/documentation/fileprovider/synchronizing-the-file-provider-extension) says the system "can also convert materialized items back into dataless items to free disk space". On iOS the provider cannot stop that: in the SDK header `NSFileProviderItem.h`, the default policy on iOS is `downloadLazilyAndEvictOnRemoteUpdate` ("Evict the file upon remote content update. Also allow eviction on low disk pressure and other triggers. This is the default policy on the root on iOS."), and the policy that prevents eviction, [`downloadEagerlyAndKeepDownloaded`](https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy/downloadeagerlyandkeepdownloaded), is listed for macOS 13.0 only.

A file the app has promised to keep offline therefore cannot live only in the system's copy. The app has to hold its own.

**Can the app's "Available offline" pin make the Files copy stay downloaded too?** Not from code on iOS, as far as the documentation goes. The keep-downloaded content policy is macOS-only (above). `requestDownloadForItem(withIdentifier:requestedRange:completionHandler:)` would let the provider ask for a download; [its web page](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/requestdownloadforitem(withidentifier:requestedrange:completionhandler:)) lists iOS 16.0, but the iOS 27.2 SDK header marks it with the macOS-only availability macro (`FILEPROVIDER_API_AVAILABILITY_V5_0`, defined as `API_AVAILABLE(macos(13.0)) ... API_UNAVAILABLE(ios, macCatalyst)`). The two Apple sources disagree; the header is what the compiler enforces. Even where it is available, it downloads once and does not prevent later eviction.

The user can pin a file themselves in the Files app. Apple's iPhone guide, [Transfer files from iPhone to a storage device, a server, or the cloud](https://support.apple.com/guide/iphone/iphe9aff429a/ios), describes "Touch and hold the file you want to keep downloaded, then tap Keep Downloaded". That section talks about syncing "with iCloud" and does not say whether the option appears for third-party providers.

**The alternative that does give one file.** The older `NSFileProviderExtension` keeps files in `<App Group>/File Provider Storage` ([`documentStorageURL`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/documentstorageurl)) and fills them in place when asked ([`startProvidingItem(at:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileproviderextension/startprovidingitem(at:completionhandler:)): "Override this method to download, create, or otherwise provide the file"). The app can read that folder, so there one file can serve both. The earlier research (#989) chose the replicated extension for other reasons, and this finding does not reopen that choice; it only records that "the system owns the copy" is a property of the replicated design, not of Files integration as such.

### 2.2 iOS: summary

| Question | Answer | Basis |
| --- | --- | --- |
| Does the Files copy have to live in system-managed storage? | Yes, for a replicated extension | Documented |
| What must `fetchContents` return? | A URL to a regular file on the same volume as `temporaryDirectoryURL()`, plus the item | Documented |
| Does the system move or clone it? | It clones it, then deletes the returned file | Documented (SDK header) |
| Can the extension keep the bytes too? | Yes: keep its own file and return a clone of it | Documented (SDK header) |
| Does that cost double the disk space? | No, if both files are on one APFS volume | Clone cost documented; same-volume for the App Group container not documented |
| Is it then one copy? | No. Two files sharing blocks, with separate lifetimes | Follows from the above |
| Can the extension read the system's copy? | No, never on iOS | Documented (SDK header) |
| Can the main app read the system's copy? | The API exists from iOS 16; only already-downloaded files; whether it succeeds from the app on iOS is not stated | Partly documented, not verified |
| Can the app stop the system evicting its copy? | No documented way on iOS | Documented (keep-downloaded policy is macOS-only) |

### 2.3 Android: `DocumentsProvider`

**The provider hands out a descriptor to its own file.** The [create-a-document-provider guide](https://developer.android.com/guide/topics/providers/create-document-provider) says:

> You must implement `openDocument()` to return a `ParcelFileDescriptor` representing the specified file. Other apps can use the returned `ParcelFileDescriptor` to stream data.

Its sample opens a `java.io.File` that the provider resolves from the document ID and returns `ParcelFileDescriptor.open(file, accessMode)`. Nothing in the guide or the [`DocumentsProvider.openDocument`](https://developer.android.com/reference/android/provider/DocumentsProvider#openDocument(java.lang.String,%20java.lang.String,%20android.os.CancellationSignal)) reference describes the system taking, moving or copying that file. The caller reads and writes through the descriptor.

**A real file on disk is the expected case for editing.** From the `openDocument` reference:

> You may return a pipe or socket pair if the mode is exclusively "r" or "w", but complex modes like "rw" imply a normal file on disk that supports seeking.

**Downloading inside `openDocument` is allowed.** The guide's sample comments: "It's OK to do network operations in this method to download the document, as long as you periodically check the CancellationSignal." The reference adds: "If you block while downloading content, you should periodically check `CancellationSignal.isCanceled()` to abort abandoned open requests."

**Edits come back to the same file.** The guide's sample attaches a close listener for write modes ("Update the file with the cloud server. The client is done writing."), and the reference says the provider "should return a reliable `ParcelFileDescriptor` to detect when the remote caller has finished reading or writing the document."

**So one copy is the default on Android.** The provider is part of the app (the earlier research covers the process model), `openDocument` can return a descriptor to the very file the app keeps for "Available offline", and an edit made through the Files app lands in that file. There is no second, system-owned store to reconcile.

Things that follow from this and are worth designing for, though not spelled out in the documentation:

- The file must stay in place while a descriptor to it is open. If the app replaces an offline file with a newer download while another app is reading it, the swap has to be done so the open descriptor stays valid.
- A write through the Files app changes the app's offline copy directly, so the app needs to treat that file as having unsynced edits until the upload finishes.
- The calling app may make its own copy of what it reads. That is that app's storage and outside Outpost's control.

### 2.4 Not verified (needs a device)

- **iOS:** that the App Group container and `temporaryDirectoryURL()` are on the same APFS volume, so that `copyItem` between them is a clone. Test: copy a large file and check that free space does not drop.
- **iOS:** that `getUserVisibleURL` succeeds when called from the main app (not the extension) for a replicated domain, and that a coordinated read of a downloaded item works.
- **iOS:** how Settings > iPhone Storage counts a file that exists as two clones (once or twice against the app). Apple documents the on-disk cost of a clone, not how the storage screen reports it.
- **iOS:** whether "Keep Downloaded" appears in the Files app for a third-party replicated provider, and whether it survives a remote update of the file.
- **iOS:** which Apple source is right about `requestDownloadForItem` on iOS (web page says iOS 16.0, SDK header says macOS only). A one-line compile test settles it.
- **iOS:** the Apple Developer Forums thread [710116](https://developer.apple.com/forums/thread/710116) on using the replicated extension on iOS could not be read by an automated fetch. It may hold developer observations on these points.
- **Android:** nothing material. The single-file answer rests on documented behavior. Replacing a file while a descriptor is open is ordinary file-system behavior and worth one test.

### 2.5 What this means for the spec

- **v1 as planned is consistent with the platform.** Keeping in-app "Available offline" files and Files-app downloads separate on iOS is what the replicated design gives by default.
- **"Merging" on iOS can only ever mean sharing disk blocks, not sharing a file.** A later version can make the extension serve `fetchContents` from the app's offline file by returning a clone, which saves the download and (if the same-volume check passes) the disk space. It cannot make an in-app pin keep the Files copy downloaded, and it cannot make the system's copy stand in for the app's.
- **The earlier research's line about this** (section 2.2 of `mobile-files-provider.md`: a `FileManager.copyItem` clone into `temporaryDirectoryURL()` "avoids both network transfer and duplicate disk blocks") is supported by Apple's documentation for the clone step, with the same-volume condition for the App Group container still unproven.
- **On Android there is nothing to merge later.** The provider can serve the app's offline file directly from the first version, if the spec wants that.

---

## Sources

### Apple, web documentation

- [`QLPreviewController`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller)
- [Quick Look framework overview](https://developer.apple.com/documentation/quicklook)
- [`QLPreviewController.canPreview(_:)`](https://developer.apple.com/documentation/quicklook/qlpreviewcontroller/canpreview(_:))
- [iPhone 11 Technical Specifications](https://support.apple.com/en-us/111865) ("Mail Attachment Support")
- [iPhone 16 Tech Specs](https://support.apple.com/en-us/121029) (checked: no such section)
- [Replicated File Provider extension](https://developer.apple.com/documentation/fileprovider/replicated-file-provider-extension)
- [Synchronizing the File Provider Extension](https://developer.apple.com/documentation/fileprovider/synchronizing-the-file-provider-extension)
- [`fetchContents(for:version:request:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileproviderreplicatedextension/fetchcontents(for:version:request:completionhandler:))
- [`NSFileProviderManager.temporaryDirectoryURL()`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/temporarydirectoryurl())
- [`NSFileProviderManager.getUserVisibleURL(for:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/getuservisibleurl(for:completionhandler:))
- [`NSFileProviderManager.documentStorageURL`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/documentstorageurl)
- [`NSFileProviderManager.evictItem(identifier:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/evictitem(identifier:completionhandler:))
- [`NSFileProviderManager.requestDownloadForItem(withIdentifier:requestedRange:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileprovidermanager/requestdownloadforitem(withidentifier:requestedrange:completionhandler:))
- [`NSFileProviderContentPolicy`](https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy), [`.downloadEagerlyAndKeepDownloaded`](https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy/downloadeagerlyandkeepdownloaded), [`.downloadLazilyAndEvictOnRemoteUpdate`](https://developer.apple.com/documentation/fileprovider/nsfileprovidercontentpolicy/downloadlazilyandevictonremoteupdate)
- [`NSFileProviderExtension.startProvidingItem(at:completionHandler:)`](https://developer.apple.com/documentation/fileprovider/nsfileproviderextension/startprovidingitem(at:completionhandler:))
- [About Apple File System](https://developer.apple.com/documentation/foundation/about-apple-file-system)
- [`FileManager.containerURL(forSecurityApplicationGroupIdentifier:)`](https://developer.apple.com/documentation/foundation/filemanager/containerurl(forsecurityapplicationgroupidentifier:))
- [Transfer files from iPhone to a storage device, a server, or the cloud](https://support.apple.com/guide/iphone/iphe9aff429a/ios) ("Keep selected files downloaded")
- WWDC 2021, [Sync files to the cloud with FileProvider on macOS](https://developer.apple.com/videos/play/wwdc2021/10182/). A macOS session; its transcript agrees with the clone model ("the system will hand you a clone of the changed file", "the system will swap out the contents of the user-visible file with what we've downloaded") but is not relied on for any iOS claim.

### Apple, SDK headers (iOS 27.2 SDK inside Xcode, not published on the web)

Path: `Xcode.app/Contents/Developer/Platforms/iPhoneOS.platform/Developer/SDKs/iPhoneOS.sdk/System/Library/Frameworks/FileProvider.framework/Headers/`

- `NSFileProviderReplicatedExtension.h`: comment on `fetchContentsForItemWithIdentifier:version:request:completionHandler:`, section "File ownership".
- `NSFileProviderManager.h`: comments on `getUserVisibleURLForItemIdentifier:completionHandler:`, `temporaryDirectoryURLWithError:` and `requestDownloadForItemWithIdentifier:requestedRange:completionHandler:`.
- `NSFileProviderItem.h`: `NSFileProviderContentPolicy` cases and their comments.
- `NSFileProviderDefines.h`: the availability macros (`FILEPROVIDER_API_AVAILABILITY_V5_0`, `..._V5_0_IOS`, `..._V3_IOS`).

### Android

- [Create a custom document provider](https://developer.android.com/guide/topics/providers/create-document-provider)
- [`DocumentsProvider`](https://developer.android.com/reference/android/provider/DocumentsProvider), [`openDocument`](https://developer.android.com/reference/android/provider/DocumentsProvider#openDocument(java.lang.String,%20java.lang.String,%20android.os.CancellationSignal))
