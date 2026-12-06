package settings

import (
	"reflect"
	"strings"
	"testing"
)

func TestThemeValidationMatchesOpenAPIEnum(t *testing.T) {
	t.Parallel()

	wantThemes := []string{
		"graphite", "cobalt", "crimson", "stone", "evergreen", "tokyo-night", "catppuccin", "nordic",
		"starship", "retro-82", "lumon", "jade-horse", "hackerman", "ethereal",
	}

	field, ok := reflect.TypeOf(PreferencePatch{}).FieldByName("Theme")
	if !ok {
		t.Fatal("PreferencePatch.Theme field not found")
	}
	enumTag := field.Tag.Get("enum")
	enumValues := strings.Split(enumTag, ",")
	if len(enumValues) != len(wantThemes) {
		t.Fatalf("PreferencePatch.Theme enum has %d values (%q), want %d", len(enumValues), enumTag, len(wantThemes))
	}
	for i, want := range wantThemes {
		if enumValues[i] != want {
			t.Errorf("enum[%d] = %q, want %q", i, enumValues[i], want)
		}
		if !isValidTheme(want) {
			t.Errorf("isValidTheme(%q) = false, want true", want)
		}
	}

	for _, bad := range []string{"", "nord", "nordic-frost", "catppuccin-latte", "retro82", "unknown"} {
		if isValidTheme(bad) {
			t.Errorf("isValidTheme(%q) = true, want false", bad)
		}
	}
}
