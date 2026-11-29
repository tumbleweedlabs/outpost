package httpapi

import (
	"encoding/json"
	"testing"
)

func TestDumpOpenAPIJSONDescribesNoteTagPath(t *testing.T) {
	raw, err := DumpOpenAPIJSON()
	if err != nil {
		t.Fatalf("DumpOpenAPIJSON: %v", err)
	}
	var spec struct {
		Components struct {
			Schemas map[string]struct {
				Properties map[string]struct {
					Description string `json:"description"`
				} `json:"properties"`
			} `json:"schemas"`
		} `json:"components"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("decode OpenAPI: %v", err)
	}
	got := spec.Components.Schemas["NoteTag"].Properties["path"].Description
	const want = "Normalized tag path without a leading hash."
	if got != want {
		t.Fatalf("NoteTag.path description = %q, want %q", got, want)
	}
}
