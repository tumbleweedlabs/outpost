package drive

import "strings"

type mediaInfo struct {
	category  string
	mediaType string
}

var extensionMediaMap = map[string]mediaInfo{
	// Images
	"jpg":  {category: "image", mediaType: "image/jpeg"},
	"jpeg": {category: "image", mediaType: "image/jpeg"},
	"png":  {category: "image", mediaType: "image/png"},
	"gif":  {category: "image", mediaType: "image/gif"},
	"webp": {category: "image", mediaType: "image/webp"},
	"svg":  {category: "image", mediaType: "image/svg+xml"},
	"avif": {category: "image", mediaType: "image/avif"},
	"bmp":  {category: "image", mediaType: "image/bmp"},
	"ico":  {category: "image", mediaType: "image/x-icon"},
	"tif":  {category: "image", mediaType: "image/tiff"},
	"tiff": {category: "image", mediaType: "image/tiff"},
	"heic": {category: "image", mediaType: "image/heic"},
	"heif": {category: "image", mediaType: "image/heif"},
	"jxl":  {category: "image", mediaType: "image/jxl"},
	"raw":  {category: "image", mediaType: "image/x-raw"},
	"dng":  {category: "image", mediaType: "image/x-adobe-dng"},
	"cr2":  {category: "image", mediaType: "image/x-canon-cr2"},
	"nef":  {category: "image", mediaType: "image/x-nikon-nef"},
	"arw":  {category: "image", mediaType: "image/x-sony-arw"},

	// Video
	"mp4":  {category: "video", mediaType: "video/mp4"},
	"m4v":  {category: "video", mediaType: "video/x-m4v"},
	"mov":  {category: "video", mediaType: "video/quicktime"},
	"webm": {category: "video", mediaType: "video/webm"},
	"mkv":  {category: "video", mediaType: "video/x-matroska"},
	"avi":  {category: "video", mediaType: "video/x-msvideo"},
	"wmv":  {category: "video", mediaType: "video/x-ms-wmv"},
	"flv":  {category: "video", mediaType: "video/x-flv"},
	"ogv":  {category: "video", mediaType: "video/ogg"},
	"3gp":  {category: "video", mediaType: "video/3gpp"},
	"mts":  {category: "video", mediaType: "video/mp2t"},

	// Audio
	"mp3":  {category: "audio", mediaType: "audio/mpeg"},
	"m4a":  {category: "audio", mediaType: "audio/mp4"},
	"aac":  {category: "audio", mediaType: "audio/aac"},
	"ogg":  {category: "audio", mediaType: "audio/ogg"},
	"oga":  {category: "audio", mediaType: "audio/ogg"},
	"opus": {category: "audio", mediaType: "audio/opus"},
	"wav":  {category: "audio", mediaType: "audio/wav"},
	"flac": {category: "audio", mediaType: "audio/flac"},
	"aiff": {category: "audio", mediaType: "audio/aiff"},
	"aif":  {category: "audio", mediaType: "audio/aiff"},
	"wma":  {category: "audio", mediaType: "audio/x-ms-wma"},
	"mid":  {category: "audio", mediaType: "audio/midi"},
	"midi": {category: "audio", mediaType: "audio/midi"},

	// PDF
	"pdf": {category: "pdf", mediaType: "application/pdf"},

	// Markdown
	"md":       {category: "markdown", mediaType: "text/markdown"},
	"markdown": {category: "markdown", mediaType: "text/markdown"},
	"mdx":      {category: "markdown", mediaType: "text/markdown"},

	// Documents
	"doc":   {category: "document", mediaType: "application/msword"},
	"docx":  {category: "document", mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
	"odt":   {category: "document", mediaType: "application/vnd.oasis.opendocument.text"},
	"rtf":   {category: "document", mediaType: "application/rtf"},
	"pages": {category: "document", mediaType: "application/vnd.apple.pages"},
	"epub":  {category: "document", mediaType: "application/epub+zip"},
	"tex":   {category: "document", mediaType: "application/x-tex"},

	// Spreadsheets
	"xls":     {category: "spreadsheet", mediaType: "application/vnd.ms-excel"},
	"xlsx":    {category: "spreadsheet", mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
	"ods":     {category: "spreadsheet", mediaType: "application/vnd.oasis.opendocument.spreadsheet"},
	"csv":     {category: "spreadsheet", mediaType: "text/csv"},
	"tsv":     {category: "spreadsheet", mediaType: "text/tab-separated-values"},
	"numbers": {category: "spreadsheet", mediaType: "application/vnd.apple.numbers"},

	// Presentations
	"ppt":  {category: "presentation", mediaType: "application/vnd.ms-powerpoint"},
	"pptx": {category: "presentation", mediaType: "application/vnd.openxmlformats-officedocument.presentationml.presentation"},
	"odp":  {category: "presentation", mediaType: "application/vnd.oasis.opendocument.presentation"},
	"key":  {category: "presentation", mediaType: "application/vnd.apple.keynote"},

	// Plain text
	"txt":  {category: "text", mediaType: "text/plain"},
	"log":  {category: "text", mediaType: "text/plain"},
	"ini":  {category: "text", mediaType: "text/plain"},
	"cfg":  {category: "text", mediaType: "text/plain"},
	"conf": {category: "text", mediaType: "text/plain"},
	"env":  {category: "text", mediaType: "text/plain"},
	"rst":  {category: "text", mediaType: "text/x-rst"},
	"org":  {category: "text", mediaType: "text/plain"},

	// Code
	"go":         {category: "code", mediaType: "text/x-go"},
	"js":         {category: "code", mediaType: "text/javascript"},
	"mjs":        {category: "code", mediaType: "text/javascript"},
	"cjs":        {category: "code", mediaType: "text/javascript"},
	"ts":         {category: "code", mediaType: "text/typescript"},
	"tsx":        {category: "code", mediaType: "text/typescript"},
	"jsx":        {category: "code", mediaType: "text/javascript"},
	"py":         {category: "code", mediaType: "text/x-python"},
	"rb":         {category: "code", mediaType: "text/x-ruby"},
	"rs":         {category: "code", mediaType: "text/x-rust"},
	"c":          {category: "code", mediaType: "text/x-c"},
	"h":          {category: "code", mediaType: "text/x-c"},
	"cpp":        {category: "code", mediaType: "text/x-c++"},
	"hpp":        {category: "code", mediaType: "text/x-c++"},
	"cc":         {category: "code", mediaType: "text/x-c++"},
	"java":       {category: "code", mediaType: "text/x-java"},
	"kt":         {category: "code", mediaType: "text/x-kotlin"},
	"swift":      {category: "code", mediaType: "text/x-swift"},
	"cs":         {category: "code", mediaType: "text/x-csharp"},
	"php":        {category: "code", mediaType: "application/x-httpd-php"},
	"sh":         {category: "code", mediaType: "application/x-sh"},
	"bash":       {category: "code", mediaType: "application/x-sh"},
	"zsh":        {category: "code", mediaType: "application/x-sh"},
	"fish":       {category: "code", mediaType: "application/x-sh"},
	"sql":        {category: "code", mediaType: "application/sql"},
	"html":       {category: "code", mediaType: "text/html"},
	"htm":        {category: "code", mediaType: "text/html"},
	"css":        {category: "code", mediaType: "text/css"},
	"scss":       {category: "code", mediaType: "text/x-scss"},
	"less":       {category: "code", mediaType: "text/x-less"},
	"json":       {category: "code", mediaType: "application/json"},
	"jsonc":      {category: "code", mediaType: "application/json"},
	"yaml":       {category: "code", mediaType: "application/yaml"},
	"yml":        {category: "code", mediaType: "application/yaml"},
	"toml":       {category: "code", mediaType: "application/toml"},
	"xml":        {category: "code", mediaType: "application/xml"},
	"vue":        {category: "code", mediaType: "text/plain"},
	"svelte":     {category: "code", mediaType: "text/plain"},
	"lua":        {category: "code", mediaType: "text/x-lua"},
	"zig":        {category: "code", mediaType: "text/plain"},
	"nix":        {category: "code", mediaType: "text/plain"},
	"dockerfile": {category: "code", mediaType: "text/plain"},
	"makefile":   {category: "code", mediaType: "text/plain"},

	// Archives
	"zip": {category: "archive", mediaType: "application/zip"},
	"tar": {category: "archive", mediaType: "application/x-tar"},
	"gz":  {category: "archive", mediaType: "application/gzip"},
	"tgz": {category: "archive", mediaType: "application/gzip"},
	"bz2": {category: "archive", mediaType: "application/x-bzip2"},
	"xz":  {category: "archive", mediaType: "application/x-xz"},
	"7z":  {category: "archive", mediaType: "application/x-7z-compressed"},
	"rar": {category: "archive", mediaType: "application/vnd.rar"},
	"zst": {category: "archive", mediaType: "application/zstd"},
}

var typeFilterAliases = map[string]string{
	"folder":        "folder",
	"folders":       "folder",
	"dir":           "folder",
	"directory":     "folder",
	"file":          "file",
	"files":         "file",
	"image":         "image",
	"images":        "image",
	"photo":         "image",
	"photos":        "image",
	"video":         "video",
	"videos":        "video",
	"audio":         "audio",
	"audios":        "audio",
	"music":         "audio",
	"pdf":           "pdf",
	"pdfs":          "pdf",
	"document":      "document",
	"documents":     "document",
	"doc":           "document",
	"docs":          "document",
	"markdown":      "markdown",
	"md":            "markdown",
	"spreadsheet":   "spreadsheet",
	"spreadsheets":  "spreadsheet",
	"presentation":  "presentation",
	"presentations": "presentation",
	"text":          "text",
	"txt":           "text",
	"code":          "code",
	"archive":       "archive",
	"archives":      "archive",
	"other":         "other",
}

// fileExtension extracts a normalized lowercase file extension without the
// leading dot. Folders and dotfiles without a secondary extension (such as
// ".gitignore") return "".
func fileExtension(name, kind string) string {
	if kind != "file" {
		return ""
	}
	dot := strings.LastIndexByte(name, '.')
	if dot <= 0 || dot == len(name)-1 {
		return ""
	}
	return strings.ToLower(name[dot+1:])
}

// mediaClassification returns the canonical media category, MIME media type,
// and space-separated searchable token string stored in drive_fts.media_category.
func mediaClassification(name, kind string) (category, mediaType, ftsTokens string) {
	if kind == "folder" {
		return "folder", "", "folder"
	}
	ext := fileExtension(name, kind)
	if info, ok := extensionMediaMap[ext]; ok {
		return info.category, info.mediaType, buildMediaFTSTokens(info.category, info.mediaType)
	}
	return "other", "application/octet-stream", "other application/octet-stream"
}

func buildMediaFTSTokens(category, mediaType string) string {
	tokens := make([]string, 0, 4)
	tokens = append(tokens, category)
	switch category {
	case "pdf", "markdown", "text", "spreadsheet", "presentation":
		tokens = append(tokens, "document")
	}
	if mediaType != "" {
		tokens = append(tokens, mediaType)
	}
	return strings.Join(tokens, " ")
}

// normalizeTypeFilter maps a user-supplied type filter (category alias or MIME
// type such as "image/png" or "application/pdf") to its canonical token.
func normalizeTypeFilter(raw string) string {
	v := strings.ToLower(strings.TrimSpace(raw))
	if v == "" {
		return ""
	}
	if canonical, ok := typeFilterAliases[v]; ok {
		return canonical
	}
	return v
}

func normalizeExtFilter(raw string) string {
	v := strings.ToLower(strings.TrimSpace(raw))
	v = strings.TrimPrefix(v, ".")
	return v
}
