// Package dav implements WebDAV XML property requests and responses.
// The propstat grouping adapts go-webdav v0.8.0's NewPropFindResponse.
// See LICENSE.go-webdav for its license.
package dav

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
)

const Namespace = "DAV:"

type Element struct {
	XMLName  xml.Name
	Attrs    []xml.Attr `xml:",any,attr"`
	Text     string     `xml:",chardata"`
	Children []Element  `xml:",any"`
}

func Property(local string, children ...Element) Element {
	return Element{XMLName: xml.Name{Space: Namespace, Local: local}, Children: children}
}

func TextProperty(local, value string) Element {
	return Element{XMLName: xml.Name{Space: Namespace, Local: local}, Text: value}
}

type PropertyRequest struct {
	XMLName  xml.Name     `xml:"DAV: propfind"`
	AllProp  *struct{}    `xml:"DAV: allprop"`
	PropName *struct{}    `xml:"DAV: propname"`
	Prop     *propertySet `xml:"DAV: prop"`
	Include  *propertySet `xml:"DAV: include"`
}

type propertySet struct {
	Elements []Element `xml:",any"`
}

func ReadPropertyRequest(raw []byte) (PropertyRequest, error) {
	if len(raw) == 0 {
		return PropertyRequest{AllProp: &struct{}{}}, nil
	}
	var req PropertyRequest
	d := xml.NewDecoder(bytes.NewReader(raw))
	if err := d.Decode(&req); err != nil {
		return req, err
	}
	for {
		token, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return req, err
		}
		switch value := token.(type) {
		case xml.CharData:
			if len(bytes.TrimSpace(value)) == 0 {
				continue
			}
		case xml.Comment, xml.ProcInst:
			continue
		}
		return req, fmt.Errorf("unexpected content after propfind")
	}
	if req.AllProp != nil && req.PropName == nil && req.Prop == nil ||
		req.AllProp == nil && req.Include == nil && (req.PropName != nil) != (req.Prop != nil) {
		return req, nil
	}
	return req, fmt.Errorf("expected exactly one property selection")
}

type MultiStatus struct {
	XMLName   xml.Name   `xml:"DAV: multistatus"`
	Responses []Response `xml:"response"`
}

type Response struct {
	Href      string     `xml:"href"`
	PropStats []propStat `xml:"propstat"`
}

type propStat struct {
	Prop   propertySet `xml:"prop"`
	Status string      `xml:"status"`
}

func (req PropertyRequest) Response(href string, supported []Element) Response {
	ok := propStat{Status: statusLine(http.StatusOK)}
	missing := propStat{Status: statusLine(http.StatusNotFound)}
	lookup := make(map[xml.Name]Element, len(supported))
	for _, prop := range supported {
		lookup[prop.XMLName] = prop
		switch {
		case req.AllProp != nil:
			ok.Prop.Elements = append(ok.Prop.Elements, prop)
		case req.PropName != nil:
			ok.Prop.Elements = append(ok.Prop.Elements, Element{XMLName: prop.XMLName})
		}
	}
	wanted := req.Prop
	if req.AllProp != nil {
		wanted = req.Include
	}
	if wanted != nil {
		for _, prop := range wanted.Elements {
			if found, exists := lookup[prop.XMLName]; exists {
				if req.Prop != nil {
					ok.Prop.Elements = append(ok.Prop.Elements, found)
				}
			} else {
				empty := Element{XMLName: prop.XMLName}
				if prop.XMLName.Space == "" {
					// Reset the default DAV namespace inherited from multistatus.
					empty.Attrs = []xml.Attr{{Name: xml.Name{Local: "xmlns"}, Value: ""}}
				}
				missing.Prop.Elements = append(missing.Prop.Elements, empty)
			}
		}
	}
	response := Response{Href: href}
	if len(ok.Prop.Elements) != 0 || len(missing.Prop.Elements) == 0 {
		response.PropStats = append(response.PropStats, ok)
	}
	if len(missing.Prop.Elements) != 0 {
		response.PropStats = append(response.PropStats, missing)
	}
	return response
}

func statusLine(code int) string {
	return fmt.Sprintf("HTTP/1.1 %d %s", code, http.StatusText(code))
}

func WriteXML(w http.ResponseWriter, status int, body any) error {
	data, err := xml.Marshal(body)
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "application/xml; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append([]byte(xml.Header), data...))
	return nil
}
