package drive

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
)

const emptyPayloadSHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

type s3Client struct {
	cfg        config.S3Settings
	httpClient *http.Client
	clock      clock.Clock
	// mode points at the assignment's write-check result. When it carries
	// one of the s3LockedCompare bits, writes take a per-key lock, compare
	// with HeadObject and then write without If-Match or If-None-Match.
	mode  *atomic.Uint32
	locks *s3KeyLocks
	// logger records each retried request. It may be nil.
	logger *slog.Logger
	// randInt64N picks a retry wait; nil uses math/rand. Tests pin it.
	randInt64N func(n int64) int64
	// retryClock times the waits between tries; nil uses real time. The
	// waits pace a remote service, so they never follow the app's clock,
	// which tests may hold still.
	retryClock clock.Clock
}

type s3Object struct {
	Key          string
	Size         int64
	LastModified time.Time
	ETag         string
}

type s3ListPage struct {
	Objects               []s3Object
	CommonPrefixes        []string
	IsTruncated           bool
	NextContinuationToken string
}

type s3ObjectMeta struct {
	Size         int64
	LastModified time.Time
	ETag         string
	ContentType  string
	Mutation     string
}

type s3GetOptions struct {
	Range       string
	IfMatch     string
	IfNoneMatch string
	IfRange     string
}

type s3GetResponse struct {
	StatusCode    int
	Body          io.ReadCloser
	Size          int64
	ContentLength int64
	ContentRange  string
	ETag          string
	LastModified  time.Time
	ContentType   string
}

type s3ErrorResponse struct {
	Code    string `xml:"Code"`
	Message string `xml:"Message"`
}

type s3StatusError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *s3StatusError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("s3: status %d (%s)", e.StatusCode, e.Code)
	}
	return fmt.Sprintf("s3: status %d", e.StatusCode)
}

func defaultS3HTTPClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
		Transport: &http.Transport{
			Proxy: http.ProxyFromEnvironment,
			DialContext: (&net.Dialer{
				Timeout:   10 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			ForceAttemptHTTP2:     true,
			MaxIdleConns:          64,
			IdleConnTimeout:       90 * time.Second,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second,
			ExpectContinueTimeout: 1 * time.Second,
		},
	}
}

func newS3Client(cfg config.S3Settings, httpClient *http.Client, clk clock.Clock) *s3Client {
	if httpClient == nil {
		httpClient = defaultS3HTTPClient()
	}
	if clk == nil {
		clk = clock.RealClock{}
	}
	return &s3Client{cfg: cfg, httpClient: httpClient, clock: clk}
}

func (c *s3Client) CheckAccess(ctx context.Context, prefix string) error {
	_, err := c.ListObjectsV2(ctx, prefix, "", 1)
	return err
}

func (c *s3Client) ListObjectsV2(ctx context.Context, prefix, continuationToken string, maxKeys int) (s3ListPage, error) {
	return c.listObjects(ctx, prefix, continuationToken, "", maxKeys)
}

func (c *s3Client) listObjects(ctx context.Context, prefix, continuationToken, delimiter string, maxKeys int) (s3ListPage, error) {
	query := url.Values{}
	if delimiter != "" {
		query.Set("delimiter", delimiter)
	}
	query.Set("encoding-type", "url")
	query.Set("list-type", "2")
	if prefix != "" {
		query.Set("prefix", prefix)
	}
	if continuationToken != "" {
		query.Set("continuation-token", continuationToken)
	}
	if maxKeys > 0 {
		query.Set("max-keys", strconv.Itoa(maxKeys))
	}
	resp, _, err := c.send(ctx, "list", s3MaxAttempts, func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodGet, "", query, nil)
	})
	if err != nil {
		return s3ListPage{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return s3ListPage{}, parseS3Error(resp)
	}
	type xmlContents struct {
		Key          string `xml:"Key"`
		LastModified string `xml:"LastModified"`
		ETag         string `xml:"ETag"`
		Size         int64  `xml:"Size"`
	}
	type xmlListResult struct {
		IsTruncated           bool          `xml:"IsTruncated"`
		NextContinuationToken string        `xml:"NextContinuationToken"`
		EncodingType          string        `xml:"EncodingType"`
		Contents              []xmlContents `xml:"Contents"`
		CommonPrefixes        []string      `xml:"CommonPrefixes>Prefix"`
	}
	var parsed xmlListResult
	if err := xml.NewDecoder(io.LimitReader(resp.Body, 32<<20)).Decode(&parsed); err != nil {
		return s3ListPage{}, fmt.Errorf("s3: decode list response: %w", err)
	}
	urlEncoded := strings.EqualFold(parsed.EncodingType, "url")
	out := s3ListPage{
		Objects:               make([]s3Object, 0, len(parsed.Contents)),
		IsTruncated:           parsed.IsTruncated,
		NextContinuationToken: parsed.NextContinuationToken,
	}
	decode := func(key string) string {
		if urlEncoded {
			if decoded, err := url.QueryUnescape(key); err == nil {
				key = decoded
			}
		}
		return key
	}
	for _, prefix := range parsed.CommonPrefixes {
		out.CommonPrefixes = append(out.CommonPrefixes, decode(prefix))
	}
	for _, entry := range parsed.Contents {
		key := decode(entry.Key)
		modTime := parseS3Time(entry.LastModified)
		out.Objects = append(out.Objects, s3Object{
			Key:          key,
			Size:         entry.Size,
			LastModified: modTime,
			ETag:         normalizeS3ETag(entry.ETag),
		})
	}
	return out, nil
}

func (c *s3Client) HeadObject(ctx context.Context, key string) (s3ObjectMeta, error) {
	resp, _, err := c.send(ctx, "head", s3MaxAttempts, func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodHead, key, nil, nil)
	})
	if err != nil {
		return s3ObjectMeta{}, err
	}
	defer resp.Body.Close()
	// On a versioned bucket a deleted key has a delete marker as its current
	// version. Some providers (iDrive e2) answer HEAD for it with 405 and
	// x-amz-delete-marker instead of 404. Either way the key holds no object.
	deleted := resp.StatusCode == http.StatusMethodNotAllowed && resp.Header.Get("X-Amz-Delete-Marker") == "true"
	if resp.StatusCode == http.StatusNotFound || deleted {
		return s3ObjectMeta{}, ErrNotFound
	}
	if resp.StatusCode != http.StatusOK {
		return s3ObjectMeta{}, parseS3Error(resp)
	}
	size := resp.ContentLength
	if size < 0 {
		if cl := resp.Header.Get("Content-Length"); cl != "" {
			if n, perr := strconv.ParseInt(cl, 10, 64); perr == nil {
				size = n
			}
		}
	}
	if size < 0 {
		size = 0
	}
	return s3ObjectMeta{
		Size:         size,
		LastModified: parseHTTPTime(resp.Header.Get("Last-Modified")),
		ETag:         normalizeS3ETag(resp.Header.Get("ETag")),
		ContentType:  resp.Header.Get("Content-Type"),
		Mutation:     resp.Header.Get("X-Amz-Meta-Outpost-Mutation"),
	}, nil
}

func (c *s3Client) GetObject(ctx context.Context, key string, opts s3GetOptions) (*s3GetResponse, error) {
	headers := make(http.Header)
	// Read the stored representation even if an external writer set
	// Content-Encoding. Go must not transparently decompress these bytes.
	headers.Set("Accept-Encoding", "identity")
	if opts.Range != "" {
		headers.Set("Range", opts.Range)
	}
	if opts.IfMatch != "" {
		headers.Set("If-Match", quoteS3ETag(opts.IfMatch))
	}
	if opts.IfNoneMatch != "" {
		headers.Set("If-None-Match", quoteS3ETag(opts.IfNoneMatch))
	}
	if opts.IfRange != "" {
		headers.Set("If-Range", opts.IfRange)
	}
	// Only the request is retried. Once the body is handed back, a failure
	// while reading it reaches the caller.
	resp, _, err := c.send(ctx, "get", s3MaxAttempts, func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodGet, key, nil, headers)
	})
	if err != nil {
		return nil, err
	}
	switch resp.StatusCode {
	case http.StatusOK, http.StatusPartialContent:
		size := resp.ContentLength
		if cr := resp.Header.Get("Content-Range"); cr != "" {
			if total, ok := parseContentRangeTotal(cr); ok {
				size = total
			}
		}
		return &s3GetResponse{
			StatusCode:    resp.StatusCode,
			Body:          resp.Body,
			Size:          size,
			ContentLength: resp.ContentLength,
			ContentRange:  resp.Header.Get("Content-Range"),
			ETag:          normalizeS3ETag(resp.Header.Get("ETag")),
			LastModified:  parseHTTPTime(resp.Header.Get("Last-Modified")),
			ContentType:   resp.Header.Get("Content-Type"),
		}, nil
	case http.StatusNotFound:
		resp.Body.Close()
		return nil, ErrNotFound
	case http.StatusPreconditionFailed:
		resp.Body.Close()
		return nil, ErrContentChanged
	case http.StatusNotModified:
		resp.Body.Close()
		return &s3GetResponse{
			StatusCode: http.StatusNotModified,
			ETag:       normalizeS3ETag(resp.Header.Get("ETag")),
		}, nil
	default:
		defer resp.Body.Close()
		return nil, parseS3Error(resp)
	}
}

func (c *s3Client) newSignedRequest(ctx context.Context, method, key string, query url.Values, extra http.Header) (*http.Request, error) {
	return c.signRequest(ctx, method, key, query, extra, nil, 0, emptyPayloadSHA256)
}

func (c *s3Client) signRequest(ctx context.Context, method, key string, query url.Values, extra http.Header, body io.Reader, size int64, payloadHash string) (*http.Request, error) {
	base, err := url.Parse(c.cfg.Endpoint)
	if err != nil {
		return nil, fmt.Errorf("s3: invalid endpoint: %w", err)
	}
	target := *base
	var rawPath string
	if c.cfg.PathStyle {
		basePath := strings.TrimRight(base.Path, "/")
		rawPath = basePath + "/" + awsEscapePathSegment(c.cfg.Bucket)
		if key != "" {
			rawPath += "/" + awsEscapePath(key)
		}
	} else {
		target.Host = c.cfg.Bucket + "." + base.Host
		rawPath = "/"
		if key != "" {
			rawPath += awsEscapePath(key)
		}
	}
	if rawPath == "" {
		rawPath = "/"
	}
	canonicalQ := canonicalQueryString(query)
	rawURL := target.Scheme + "://" + target.Host + rawPath
	if canonicalQ != "" {
		rawURL += "?" + canonicalQ
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, err
	}
	req.Host = target.Host
	req.ContentLength = size
	for k, vals := range extra {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	now := c.clock.Now().UTC()
	amzDate := now.Format("20060102T150405Z")
	dateStamp := now.Format("20060102")
	req.Header.Set("x-amz-date", amzDate)
	req.Header.Set("x-amz-content-sha256", payloadHash)

	region := c.cfg.Region
	if region == "" {
		region = "us-east-1"
	}
	headers := []string{"host"}
	canonical := map[string]string{"host": strings.ToLower(req.Host)}
	for k, values := range req.Header {
		lower := strings.ToLower(k)
		if strings.HasPrefix(lower, "x-amz-") || lower == "if-match" || lower == "if-none-match" {
			headers = append(headers, lower)
			canonical[lower] = strings.Join(strings.Fields(strings.Join(values, ",")), " ")
		}
	}
	slices.Sort(headers)
	var canonicalHeaders strings.Builder
	for _, name := range headers {
		fmt.Fprintf(&canonicalHeaders, "%s:%s\n", name, canonical[name])
	}
	signedHeaders := strings.Join(headers, ";")
	canonicalRequest := strings.Join([]string{
		method,
		rawPath,
		canonicalQ,
		canonicalHeaders.String(),
		signedHeaders,
		payloadHash,
	}, "\n")
	scope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, region)
	hash := sha256.Sum256([]byte(canonicalRequest))
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		scope,
		hex.EncodeToString(hash[:]),
	}, "\n")
	sig := signAWSV4(c.cfg.SecretAccessKey, dateStamp, region, "s3", stringToSign)
	req.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		c.cfg.AccessKeyID, scope, signedHeaders, sig))
	return req, nil
}

func signAWSV4(secret, dateStamp, region, service, stringToSign string) string {
	kDate := hmacSHA256([]byte("AWS4"+secret), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	kSigning := hmacSHA256(kService, []byte("aws4_request"))
	return hex.EncodeToString(hmacSHA256(kSigning, []byte(stringToSign)))
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func canonicalQueryString(values url.Values) string {
	if len(values) == 0 {
		return ""
	}
	type pair struct{ k, v string }
	pairs := make([]pair, 0, len(values))
	for k, vals := range values {
		ek := awsEscapeComponent(k)
		if len(vals) == 0 {
			pairs = append(pairs, pair{k: ek, v: ""})
			continue
		}
		for _, v := range vals {
			pairs = append(pairs, pair{k: ek, v: awsEscapeComponent(v)})
		}
	}
	slices.SortFunc(pairs, func(a, b pair) int {
		if a.k != b.k {
			return strings.Compare(a.k, b.k)
		}
		return strings.Compare(a.v, b.v)
	})
	var b strings.Builder
	for i, p := range pairs {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(p.k)
		b.WriteByte('=')
		b.WriteString(p.v)
	}
	return b.String()
}

func awsEscapePath(p string) string {
	parts := strings.Split(p, "/")
	for i, seg := range parts {
		parts[i] = awsEscapePathSegment(seg)
	}
	return strings.Join(parts, "/")
}

func awsEscapePathSegment(seg string) string {
	return awsEscapeComponent(seg)
}

func awsEscapeComponent(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	const hexChars = "0123456789ABCDEF"
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ||
			ch == '-' || ch == '_' || ch == '.' || ch == '~' {
			b.WriteByte(ch)
		} else {
			b.WriteByte('%')
			b.WriteByte(hexChars[ch>>4])
			b.WriteByte(hexChars[ch&0x0f])
		}
	}
	return b.String()
}

func normalizeS3ETag(raw string) string {
	raw = strings.TrimSpace(raw)
	raw = strings.TrimPrefix(raw, "W/")
	return strings.Trim(raw, `"`)
}

func quoteS3ETag(raw string) string {
	clean := normalizeS3ETag(raw)
	if clean == "" {
		return ""
	}
	return `"` + clean + `"`
}

func parseS3Time(raw string) time.Time {
	raw = strings.TrimSpace(raw)
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.000Z"} {
		if ts, err := time.Parse(layout, raw); err == nil {
			return ts.UTC()
		}
	}
	return time.Time{}
}

func parseHTTPTime(raw string) time.Time {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}
	}
	if ts, err := http.ParseTime(raw); err == nil {
		return ts.UTC()
	}
	return parseS3Time(raw)
}

func parseContentRangeTotal(header string) (int64, bool) {
	_, rest, ok := strings.Cut(header, "/")
	if !ok || rest == "*" {
		return 0, false
	}
	n, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64)
	if err != nil || n < 0 {
		return 0, false
	}
	return n, true
}

func parseS3Error(resp *http.Response) error {
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
	var parsed s3ErrorResponse
	_ = xml.Unmarshal(body, &parsed)
	if resp.StatusCode == http.StatusNotFound || parsed.Code == "NoSuchKey" {
		return ErrNotFound
	}
	statusErr := &s3StatusError{StatusCode: resp.StatusCode, Code: parsed.Code, Message: parsed.Message}
	if resp.StatusCode >= 500 || resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusUnauthorized ||
		resp.StatusCode == http.StatusTooManyRequests || parsed.Code == "NoSuchBucket" {
		return errors.Join(ErrUnavailable, statusErr)
	}
	return statusErr
}
