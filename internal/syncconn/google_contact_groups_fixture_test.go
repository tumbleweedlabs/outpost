package syncconn_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
)

// The fake's contact groups, as the People API keeps them: a group's
// members are the memberships on each member contact, so changing them
// changes those contacts and their versions.

// stampGroup gives a group a new etag, as Google does when it changes.
func (p *googleProvider) stampGroup(group map[string]any) {
	p.version++
	id := strings.TrimPrefix(group["resourceName"].(string), "contactGroups/")
	group["etag"] = fmt.Sprintf("%s-v%d", id, p.version)
}

// group returns the live group with the resource name, or nil. Called with
// p.mu held.
func (p *googleProvider) group(resourceName string) map[string]any {
	for _, group := range p.groups {
		if group["resourceName"] == resourceName {
			if metadata, _ := group["metadata"].(map[string]any); metadata != nil && metadata["deleted"] == true {
				return nil
			}
			return group
		}
	}
	return nil
}

// groupNamed returns another live user group with the name, or nil.
func (p *googleProvider) groupNamed(name, except string) map[string]any {
	for _, group := range p.groups {
		if group["resourceName"] != except && group["groupType"] == "USER_CONTACT_GROUP" && strings.EqualFold(fmt.Sprint(group["name"]), name) &&
			p.group(group["resourceName"].(string)) != nil {
			return group
		}
	}
	return nil
}

// personGroups lists the groups a person belongs to.
func personGroups(person *googleFakeContact) []string {
	var groups []string
	memberships, _ := person.body["memberships"].([]any)
	for _, membership := range memberships {
		entry, _ := membership.(map[string]any)
		if group, _ := entry["contactGroupMembership"].(map[string]any); group != nil {
			groups = append(groups, fmt.Sprint(group["contactGroupResourceName"]))
		}
	}
	return groups
}

// setMembership puts a person in or out of a group, giving it a new version
// when that changes anything. Called with p.mu held.
func (p *googleProvider) setMembership(name string, person *googleFakeContact, group string, in bool) {
	normalizeMemberships(person)
	if slices.Contains(personGroups(person), group) == in {
		return
	}
	memberships, _ := person.body["memberships"].([]any)
	if in {
		memberships = append(memberships, map[string]any{"contactGroupMembership": map[string]any{"contactGroupResourceName": group}})
	} else {
		memberships = slices.DeleteFunc(memberships, func(membership any) bool {
			entry, _ := membership.(map[string]any)
			ref, _ := entry["contactGroupMembership"].(map[string]any)
			return ref != nil && ref["contactGroupResourceName"] == group
		})
	}
	person.body["memberships"] = memberships
	p.version++
	person.version = p.version
	p.stampPerson(name, person)
}

// normalizeMemberships stores a person's memberships as decoded JSON, as
// seeded people carry typed slices.
func normalizeMemberships(person *googleFakeContact) {
	switch memberships := person.body["memberships"].(type) {
	case []map[string]any:
		converted := make([]any, len(memberships))
		for i, membership := range memberships {
			converted[i] = membership
		}
		person.body["memberships"] = converted
	case []any, nil:
	}
}

// groupMembers lists the live contacts in a group.
func (p *googleProvider) groupMembers(resourceName string) []string {
	var members []string
	for name, person := range p.people {
		normalizeMemberships(person)
		if !person.deleted && slices.Contains(personGroups(person), resourceName) {
			members = append(members, name)
		}
	}
	slices.Sort(members)
	return members
}

// groupMembersOf returns the members of a group on Google.
func (p *googleProvider) groupMembersOf(resourceName string) []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.groupMembers(resourceName)
}

// liveGroup returns a copy of a group Google has, or nil.
func (p *googleProvider) liveGroup(resourceName string) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	group := p.group(resourceName)
	if group == nil {
		return nil
	}
	return copyJSON(group)
}

// groupByName returns a copy of the live user group with the name, or nil.
func (p *googleProvider) groupByName(name string) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	if group := p.groupNamed(name, ""); group != nil {
		return copyJSON(group)
	}
	return nil
}

// renameGroup renames a group on Google, as another client would.
func (p *googleProvider) renameGroup(resourceName, name string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	group := p.group(resourceName)
	group["name"], group["formattedName"] = name, name
	p.stampGroup(group)
}

// setPersonClientData replaces a stored person's clientData on the fake Google
// provider (e.g. to simulate legacy urn:uuid: outpost-uid values).
func (p *googleProvider) setPersonClientData(resourceName string, data []map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if person := p.people[resourceName]; person != nil {
		person.body["clientData"] = data
	}
}

// setGroupClientData replaces a stored group's clientData on the fake Google
// provider (e.g. to simulate legacy urn:uuid: outpost-uid values).
func (p *googleProvider) setGroupClientData(resourceName string, data []map[string]any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if group := p.group(resourceName); group != nil {
		group["clientData"] = data
	}
}

// removeGroup deletes a group on Google, as another client would. Google
// keeps its members and drops their memberships.
func (p *googleProvider) removeGroup(resourceName string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.dropGroup(resourceName)
}

// dropGroup deletes a group and the memberships in it. Called with p.mu held.
func (p *googleProvider) dropGroup(resourceName string) {
	for _, member := range p.groupMembers(resourceName) {
		p.setMembership(member, p.people[member], resourceName, false)
	}
	p.groups = slices.DeleteFunc(p.groups, func(entry map[string]any) bool { return entry["resourceName"] == resourceName })
	p.version++
}

// groupRead serves contactGroups.get and people.batchGet. Called with p.mu
// held; it reports whether it answered.
func (p *googleProvider) groupRead(w http.ResponseWriter, req *http.Request, rest string) bool {
	query := req.URL.Query()
	switch {
	case rest == "people:batchGet":
		var responses []map[string]any
		for _, name := range query["resourceNames"] {
			if person := p.people[name]; person != nil && !person.deleted {
				responses = append(responses, map[string]any{"httpStatusCode": 200, "requestedResourceName": name, "person": person.body})
			} else {
				responses = append(responses, map[string]any{"httpStatusCode": 404, "requestedResourceName": name,
					"status": map[string]any{"code": 5, "message": "Requested entity was not found."}})
			}
		}
		writeGoogleJSON(w, map[string]any{"responses": responses})
		return true
	case strings.HasPrefix(rest, "contactGroups/"):
		group := p.group(rest)
		if group == nil {
			googleProblem(w, http.StatusNotFound, "NOT_FOUND", "NOT_FOUND", "Requested entity was not found.")
			return true
		}
		answer := copyJSON(group)
		if query.Get("maxMembers") != "" {
			if members := p.groupMembers(rest); len(members) > 0 {
				answer["memberResourceNames"] = members
				answer["memberCount"] = len(members)
			}
		}
		writeGoogleJSON(w, answer)
		return true
	}
	return false
}

// groupWrite serves contactGroups.create, update, delete and members.modify.
// Called with p.mu held; it reports whether it answered.
func (p *googleProvider) groupWrite(w http.ResponseWriter, req *http.Request, rest string, body map[string]any, answer func(map[string]any)) bool {
	notFound := func() {
		googleProblem(w, http.StatusNotFound, "NOT_FOUND", "NOT_FOUND", "Requested entity was not found.")
	}
	taken := func() {
		googleProblem(w, http.StatusConflict, "ALREADY_EXISTS", "ALREADY_EXISTS", "Contact group name already exists.")
	}
	switch {
	case rest == "contactGroups" && req.Method == http.MethodPost:
		fields, _ := body["contactGroup"].(map[string]any)
		name := strings.TrimSpace(fmt.Sprint(fields["name"]))
		if fields == nil || name == "" {
			googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "Contact group name must be specified.")
			return true
		}
		if p.groupNamed(name, "") != nil {
			taken()
			return true
		}
		p.createdGroups++
		group := map[string]any{"resourceName": fmt.Sprintf("contactGroups/g9%03d", p.createdGroups), "groupType": "USER_CONTACT_GROUP",
			"name": name, "formattedName": name}
		if data, ok := fields["clientData"]; ok {
			group["clientData"] = data
		}
		p.stampGroup(group)
		p.groups = append(p.groups, group)
		answer(copyJSON(group))
	case strings.HasSuffix(rest, "/members:modify") && req.Method == http.MethodPost:
		name := strings.TrimSuffix(rest, "/members:modify")
		if p.group(name) == nil {
			notFound()
			return true
		}
		var missing []string
		for key, in := range map[string]bool{"resourceNamesToAdd": true, "resourceNamesToRemove": false} {
			names, _ := body[key].([]any)
			for _, member := range names {
				person := p.people[fmt.Sprint(member)]
				if person == nil || person.deleted {
					missing = append(missing, fmt.Sprint(member))
					continue
				}
				p.setMembership(fmt.Sprint(member), person, name, in)
			}
		}
		result := map[string]any{}
		if missing != nil {
			result["notFoundResourceNames"] = missing
		}
		answer(result)
	case strings.HasPrefix(rest, "contactGroups/") && req.Method == http.MethodPut:
		group := p.group(rest)
		fields, _ := body["contactGroup"].(map[string]any)
		switch {
		case group == nil:
			notFound()
		case fields == nil || body["updateGroupFields"] != "name":
			googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "Outpost must update the name only.")
		case fields["etag"] != group["etag"]:
			googleProblem(w, http.StatusBadRequest, "FAILED_PRECONDITION", "failedPrecondition",
				"Request contact_group.etag is different than the current contact_group.etag. Clear local cache and get the latest contact group.")
		case p.groupNamed(fmt.Sprint(fields["name"]), rest) != nil:
			taken()
		default:
			group["name"], group["formattedName"] = fields["name"], fields["name"]
			p.stampGroup(group)
			answer(copyJSON(group))
		}
	case strings.HasPrefix(rest, "contactGroups/") && req.Method == http.MethodDelete:
		group := p.group(rest)
		if group == nil {
			notFound()
			return true
		}
		if req.URL.Query().Get("deleteContacts") == "true" {
			googleProblem(w, http.StatusBadRequest, "INVALID_ARGUMENT", "INVALID_ARGUMENT", "Outpost must keep the member contacts.")
			return true
		}
		p.dropGroup(rest)
		answer(map[string]any{})
	default:
		return false
	}
	return true
}

// copyJSON copies a resource the fake stores, so a caller cannot change it.
func copyJSON(value map[string]any) map[string]any {
	data, _ := json.Marshal(value)
	var copied map[string]any
	_ = json.Unmarshal(data, &copied)
	return copied
}
