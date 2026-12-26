package locationlookup

import (
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/fts"
)

// FormatBusinessLocation formats an outside location hit cleanly as
// "Name, Street Address" when name and formattedAddress are both present and
// distinct, avoiding duplicate prefixes (such as a street address repeated as
// both name and address). Shared across Photon, Google Places, and Mapbox.
func FormatBusinessLocation(name, formattedAddress string) (value, label, subtitle string) {
	cleanName := sanitizeLocationPart(name)
	cleanAddr := sanitizeLocationPart(formattedAddress)

	switch {
	case cleanName == "" && cleanAddr == "":
		return "", "", ""
	case cleanName == "":
		return cleanAddr, cleanAddr, ""
	case cleanAddr == "":
		return cleanName, cleanName, ""
	}

	normName := fts.NormalizeLocationKey(cleanName)
	normAddr := fts.NormalizeLocationKey(cleanAddr)
	if normName == normAddr || strings.HasPrefix(normAddr, normName+",") || strings.HasPrefix(normAddr, normName+" ") {
		return cleanAddr, cleanAddr, ""
	}
	return cleanName + ", " + cleanAddr, cleanName, cleanAddr
}

func sanitizeLocationPart(raw string) string {
	raw = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			if r == '\n' || r == '\r' || r == '\t' {
				return ' '
			}
			return -1
		}
		return r
	}, raw)
	return strings.Join(strings.Fields(raw), " ")
}

type photonProperties struct {
	Name        string `json:"name"`
	HouseNumber string `json:"housenumber"`
	Street      string `json:"street"`
	Locality    string `json:"locality"`
	District    string `json:"district"`
	City        string `json:"city"`
	County      string `json:"county"`
	State       string `json:"state"`
	Postcode    string `json:"postcode"`
	Country     string `json:"country"`
}

func formatPhotonProperties(p photonProperties) (value, label, subtitle string) {
	name := sanitizeLocationPart(p.Name)
	house := sanitizeLocationPart(p.HouseNumber)
	street := sanitizeLocationPart(p.Street)
	city := sanitizeLocationPart(p.City)
	if city == "" {
		city = sanitizeLocationPart(p.Locality)
	}
	if city == "" {
		city = sanitizeLocationPart(p.District)
	}
	state := sanitizeLocationPart(p.State)
	postcode := sanitizeLocationPart(p.Postcode)
	country := sanitizeLocationPart(p.Country)

	var streetLine string
	switch {
	case house != "" && street != "":
		if strings.HasPrefix(strings.ToLower(street), strings.ToLower(house)+" ") || strings.EqualFold(street, house) {
			streetLine = street
		} else {
			streetLine = house + " " + street
		}
	case street != "":
		streetLine = street
	case house != "":
		streetLine = house
	}

	var regionPostal string
	switch {
	case state != "" && postcode != "":
		regionPostal = state + " " + postcode
	case state != "":
		regionPostal = state
	case postcode != "":
		regionPostal = postcode
	}

	var addrParts []string
	seen := make(map[string]struct{}, 5)
	addPart := func(part string) {
		if part == "" {
			return
		}
		key := fts.NormalizeLocationKey(part)
		if key == "" {
			return
		}
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		addrParts = append(addrParts, part)
	}

	// If name duplicates the street line (or street/city), treat it as the primary
	// label without repeating it in the address remainder.
	normName := fts.NormalizeLocationKey(name)
	if streetLine != "" {
		if normName != "" && (normName == fts.NormalizeLocationKey(streetLine) || normName == fts.NormalizeLocationKey(street)) {
			name = ""
		}
	}

	if name != "" {
		// Avoid duplicating city/state/country when the hit itself is a city/state/country.
		seen[normName] = struct{}{}
		addPart(streetLine)
		addPart(city)
		addPart(regionPostal)
		addPart(country)
		addr := strings.Join(addrParts, ", ")
		return FormatBusinessLocation(name, addr)
	}

	// Pure street or administrative address without a distinct POI name.
	if streetLine != "" {
		var tail []string
		seen[fts.NormalizeLocationKey(streetLine)] = struct{}{}
		for _, part := range []string{city, regionPostal, country} {
			if part == "" {
				continue
			}
			key := fts.NormalizeLocationKey(part)
			if key == "" {
				continue
			}
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			tail = append(tail, part)
		}
		sub := strings.Join(tail, ", ")
		if sub == "" {
			return streetLine, streetLine, ""
		}
		return streetLine + ", " + sub, streetLine, sub
	}

	addPart(city)
	addPart(regionPostal)
	addPart(country)
	if len(addrParts) == 0 {
		return "", "", ""
	}
	primary := addrParts[0]
	sub := strings.Join(addrParts[1:], ", ")
	if sub == "" {
		return primary, primary, ""
	}
	return primary + ", " + sub, primary, sub
}
