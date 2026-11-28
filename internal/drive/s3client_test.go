package drive

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

func verifySigV4Header(r *http.Request, accessKey, secretKey, region string) error {
	authHeader := r.Header.Get("Authorization")
	if !strings.HasPrefix(authHeader, "AWS4-HMAC-SHA256 ") {
		return fmt.Errorf("missing AWS4-HMAC-SHA256 Authorization header: %q", authHeader)
	}
	parts := map[string]string{}
	for _, part := range strings.Split(strings.TrimPrefix(authHeader, "AWS4-HMAC-SHA256 "), ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if ok {
			parts[k] = v
		}
	}
	amzDate := r.Header.Get("X-Amz-Date")
	if len(amzDate) < 8 {
		return fmt.Errorf("invalid X-Amz-Date: %q", amzDate)
	}
	dateStamp := amzDate[:8]
	wantCred := fmt.Sprintf("%s/%s/%s/s3/aws4_request", accessKey, dateStamp, region)
	if parts["Credential"] != wantCred {
		return fmt.Errorf("credential = %q, want %q", parts["Credential"], wantCred)
	}
	payloadHash := r.Header.Get("X-Amz-Content-Sha256")
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return err
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	sum := sha256.Sum256(raw)
	if payloadHash != hex.EncodeToString(sum[:]) {
		return fmt.Errorf("payload hash does not match the request bytes")
	}

	signedHeaders := strings.Split(parts["SignedHeaders"], ";")
	var canonicalHeaders strings.Builder
	for _, h := range signedHeaders {
		var val string
		if h == "host" {
			val = r.Host
		} else {
			val = strings.Join(r.Header.Values(h), ",")
		}
		canonicalHeaders.WriteString(h)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(strings.TrimSpace(val))
		canonicalHeaders.WriteByte('\n')
	}
	canonicalURI := awsEscapePath(r.URL.Path)
	canonicalQuery := canonicalQueryString(r.URL.Query())
	canonicalReq := strings.Join([]string{
		r.Method, canonicalURI, canonicalQuery, canonicalHeaders.String(), parts["SignedHeaders"], payloadHash,
	}, "\n")
	hash := sha256.Sum256([]byte(canonicalReq))
	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, region)
	stringToSign := strings.Join([]string{"AWS4-HMAC-SHA256", amzDate, scope, hex.EncodeToString(hash[:])}, "\n")

	mac := func(key []byte, data string) []byte {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(data))
		return h.Sum(nil)
	}
	kDate := mac([]byte("AWS4"+secretKey), dateStamp)
	kRegion := mac(kDate, region)
	kService := mac(kRegion, "s3")
	kSigning := mac(kService, "aws4_request")
	wantSig := hex.EncodeToString(mac(kSigning, stringToSign))
	if !hmac.Equal([]byte(parts["Signature"]), []byte(wantSig)) {
		return fmt.Errorf("signature mismatch: got %q want %q", parts["Signature"], wantSig)
	}
	return nil
}

func TestS3ClientSigV4PaginationRangeAndErrors(t *testing.T) {
	t.Parallel()
	const (
		accessKey = "AKIAUNITTEST"
		secretKey = "unit-test-secret-key"
		region    = "us-west-2"
		bucket    = "docs-bucket"
	)

	objects := map[string][]byte{
		"prefix/a file [1].txt": []byte("0123456789abcdef"),
		"prefix/sub/b.txt":      []byte("second object"),
		"prefix/sub/c.txt":      []byte("third object"),
	}
	modTime := time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := verifySigV4Header(r, accessKey, secretKey, region); err != nil {
			w.WriteHeader(http.StatusForbidden)
			_, _ = fmt.Fprintf(w, `<Error><Code>SignatureDoesNotMatch</Code><Message>%s</Message></Error>`, err.Error())
			return
		}
		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		reqBucket, key, _ := strings.Cut(trimmed, "/")
		if reqBucket != bucket {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`<Error><Code>NoSuchBucket</Code><Message>No such bucket</Message></Error>`))
			return
		}
		if r.Method == http.MethodGet && key == "" && r.URL.Query().Get("list-type") == "2" {
			prefix := r.URL.Query().Get("prefix")
			var keys []string
			for k := range objects {
				if strings.HasPrefix(k, prefix) {
					keys = append(keys, k)
				}
			}
			sort.Strings(keys)
			start := 0
			if tok := r.URL.Query().Get("continuation-token"); tok != "" {
				start, _ = strconv.Atoi(tok)
			}
			maxKeys := 2
			if mk, err := strconv.Atoi(r.URL.Query().Get("max-keys")); err == nil && mk > 0 && mk < maxKeys {
				maxKeys = mk
			}
			end := min(start+maxKeys, len(keys))
			var res struct {
				XMLName               xml.Name `xml:"ListBucketResult"`
				IsTruncated           bool     `xml:"IsTruncated"`
				EncodingType          string   `xml:"EncodingType,omitempty"`
				NextContinuationToken string   `xml:"NextContinuationToken,omitempty"`
				Contents              []struct {
					Key          string `xml:"Key"`
					LastModified string `xml:"LastModified"`
					ETag         string `xml:"ETag"`
					Size         int64  `xml:"Size"`
				} `xml:"Contents"`
			}
			res.EncodingType = r.URL.Query().Get("encoding-type")
			res.IsTruncated = end < len(keys)
			if res.IsTruncated {
				res.NextContinuationToken = strconv.Itoa(end)
			}
			for _, k := range keys[start:end] {
				sum := sha256.Sum256(objects[k])
				encodedKey := k
				if res.EncodingType == "url" {
					encodedKey = url.QueryEscape(k)
				}
				res.Contents = append(res.Contents, struct {
					Key          string `xml:"Key"`
					LastModified string `xml:"LastModified"`
					ETag         string `xml:"ETag"`
					Size         int64  `xml:"Size"`
				}{
					Key:          encodedKey,
					LastModified: modTime.Format(time.RFC3339),
					ETag:         `"` + hex.EncodeToString(sum[:8]) + `"`,
					Size:         int64(len(objects[k])),
				})
			}
			w.Header().Set("Content-Type", "application/xml")
			_ = xml.NewEncoder(w).Encode(res)
			return
		}
		data, ok := objects[key]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`<Error><Code>NoSuchKey</Code><Message>Not found</Message></Error>`))
			return
		}
		sum := sha256.Sum256(data)
		etag := `"` + hex.EncodeToString(sum[:8]) + `"`
		if im := r.Header.Get("If-Match"); im != "" && im != etag {
			w.WriteHeader(http.StatusPreconditionFailed)
			_, _ = w.Write([]byte(`<Error><Code>PreconditionFailed</Code><Message>ETag mismatch</Message></Error>`))
			return
		}
		w.Header().Set("ETag", etag)
		w.Header().Set("Last-Modified", modTime.Format(http.TimeFormat))
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.WriteHeader(http.StatusOK)
			return
		}
		if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
			parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
			start, _ := strconv.Atoi(parts[0])
			end, _ := strconv.Atoi(parts[1])
			slice := data[start : end+1]
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
			w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(slice)
			return
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		_, _ = w.Write(data)
	}))
	defer srv.Close()

	cfg := config.S3Settings{
		Endpoint:        srv.URL,
		Region:          region,
		Bucket:          bucket,
		Prefix:          "prefix",
		PathStyle:       true,
		AccessKeyID:     accessKey,
		SecretAccessKey: secretKey,
	}
	client := newS3Client(cfg, srv.Client(), clock.RealClock{})
	if err := client.CheckAccess(t.Context(), "prefix/"); err != nil {
		t.Fatalf("CheckAccess: %v", err)
	}

	// Paginated ListObjectsV2 across 2 pages with URL-encoded special characters.
	var listed []s3Object
	token := ""
	pages := 0
	for {
		page, err := client.ListObjectsV2(t.Context(), "prefix/", token, 1000)
		if err != nil {
			t.Fatalf("ListObjectsV2 page %d: %v", pages, err)
		}
		pages++
		listed = append(listed, page.Objects...)
		if !page.IsTruncated {
			break
		}
		token = page.NextContinuationToken
	}
	if pages != 2 || len(listed) != 3 {
		t.Fatalf("pages=%d listed=%d, want 2 pages / 3 objects", pages, len(listed))
	}
	if listed[0].Key != "prefix/a file [1].txt" {
		t.Fatalf("first key = %q, want decoded spaces/brackets", listed[0].Key)
	}

	// HeadObject and bounded Range GetObject with If-Match.
	head, err := client.HeadObject(t.Context(), "prefix/a file [1].txt")
	if err != nil {
		t.Fatalf("HeadObject: %v", err)
	}
	if head.Size != 16 || head.ETag == "" {
		t.Fatalf("unexpected head: %+v", head)
	}
	got, err := client.GetObject(t.Context(), "prefix/a file [1].txt", s3GetOptions{
		Range:   "bytes=2-7",
		IfMatch: `"` + head.ETag + `"`,
	})
	if err != nil {
		t.Fatalf("GetObject range: %v", err)
	}
	body, err := io.ReadAll(got.Body)
	_ = got.Body.Close()
	if err != nil || got.StatusCode != http.StatusPartialContent || string(body) != "234567" {
		t.Fatalf("range body=%q status=%d err=%v", body, got.StatusCode, err)
	}

	// Mismatched If-Match returns ErrContentChanged.
	_, err = client.GetObject(t.Context(), "prefix/a file [1].txt", s3GetOptions{IfMatch: `"stale"`})
	if !errors.Is(err, ErrContentChanged) {
		t.Fatalf("expected ErrContentChanged, got %v", err)
	}

	// Wrong secret fails signature verification cleanly.
	badCfg := cfg
	badCfg.SecretAccessKey = "wrong-secret"
	badClient := newS3Client(badCfg, srv.Client(), clock.RealClock{})
	if err := badClient.CheckAccess(t.Context(), "prefix/"); err == nil {
		t.Fatal("expected CheckAccess with wrong secret to fail")
	}
}

func TestS3MultipartPublicationUsesLiveCondition(t *testing.T) {
	t.Parallel()
	const accessKey, secret, region = "S3-TEST-ID", "fixture-secret", "us-east-1"
	type state struct {
		aborted   bool
		staged    string
		published string
	}
	for _, test := range []struct {
		name, match string
		want        error
	}{
		{name: "fresh replacement", match: "current", want: nil},
		{name: "stale replacement", match: "old", want: errS3Condition},
	} {
		t.Run(test.name, func(t *testing.T) {
			var objects state
			messages := make(chan state, 8)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if err := verifySigV4Header(r, accessKey, secret, region); err != nil {
					t.Errorf("request signature: %v", err)
					w.WriteHeader(http.StatusForbidden)
					return
				}
				query := r.URL.Query()
				switch {
				case r.Method == http.MethodPost && query.Has("uploads"):
					_, _ = io.WriteString(w, "<InitiateMultipartUploadResult><UploadId>new</UploadId></InitiateMultipartUploadResult>")
				case r.Method == http.MethodPut && query.Get("uploadId") == "new" && query.Get("partNumber") == "1":
					raw, _ := io.ReadAll(r.Body)
					objects.staged = string(raw)
					w.Header().Set("ETag", `"part-etag"`)
					w.WriteHeader(http.StatusOK)
				case r.Method == http.MethodPost && query.Get("uploadId") == "new":
					var xmlBody struct {
						Parts []s3CompletedPart `xml:"Part"`
					}
					if err := xml.NewDecoder(r.Body).Decode(&xmlBody); err != nil || len(xmlBody.Parts) != 1 ||
						xmlBody.Parts[0].PartNumber != 1 || xmlBody.Parts[0].ETag != `"part-etag"` {
						t.Errorf("invalid CompleteMultipartUpload body: %+v, %v", xmlBody, err)
					}
					if r.Header.Get("If-Match") != `"current"` {
						w.WriteHeader(http.StatusPreconditionFailed)
					} else {
						objects.published = objects.staged
						messages <- objects
						_, _ = io.WriteString(w, "<CompleteMultipartUploadResult><ETag>new-etag</ETag></CompleteMultipartUploadResult>")
					}
				case r.Method == http.MethodDelete && query.Get("uploadId") == "new":
					objects.aborted = true
					messages <- objects
					w.WriteHeader(http.StatusNoContent)
				default:
					t.Errorf("unexpected multipart request: %s %s", r.Method, r.URL.String())
					w.WriteHeader(http.StatusBadRequest)
				}
			}))
			defer server.Close()
			cfg := config.S3Settings{Endpoint: server.URL, Bucket: "bucket", PathStyle: true, AccessKeyID: accessKey, SecretAccessKey: secret, Region: region}
			client := newS3Client(cfg, server.Client(), clock.RealClock{})
			payload := "note bytes"
			err := client.putMultipart(t.Context(), "file.md", strings.NewReader(payload), int64(len(payload)), test.match, nil)
			if !errors.Is(err, test.want) {
				t.Fatalf("multipart result = %v, want %v", err, test.want)
			}
			select {
			case updated := <-messages:
				if test.want == nil && updated.published != payload || test.want != nil && (!updated.aborted || updated.published != "") {
					t.Fatalf("multipart storage state: %+v", updated)
				}
			default:
				t.Fatal("no completion or abort reached storage")
			}
		})
	}
}
