package drive

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

const (
	s3MaxPutSize   = 5 << 30
	s3MaxPartCount = 10_000
	s3PartSize     = 64 << 20
)

type s3CompletedPart struct {
	PartNumber int64
	ETag       string
}

// tus chunks are staged on disk. For objects larger than a single PUT, send
// bounded sections to S3 and apply the condition to CompleteMultipartUpload,
// or, without conditional writes, the locked compare before it.
func (c *s3Client) putMultipart(ctx context.Context, key string, src io.ReaderAt, size int64, match string, headers http.Header) error {
	partSize := max(int64(s3PartSize), (size-1)/s3MaxPartCount+1)
	if partSize > s3MaxPutSize {
		return errors.New("object exceeds S3 multipart limits")
	}
	// Decide before staging parts, so a write check that finishes during the
	// upload can't switch how this upload completes.
	fallback := c.fallbackWrites()
	var initiated struct {
		XMLName  xml.Name `xml:"InitiateMultipartUploadResult"`
		UploadID string   `xml:"UploadId"`
	}
	// Starting an upload is sent once: a retry after a lost answer would
	// leave an upload behind that nothing aborts.
	if _, err := c.readMultipartResponse(ctx, "start multipart", 1, func() (*http.Request, error) {
		return c.newSignedRequest(ctx, http.MethodPost, key, url.Values{"uploads": {""}}, headers)
	}, nil, &initiated); err != nil {
		return err
	}
	if initiated.UploadID == "" {
		return ErrUnavailable
	}
	query := url.Values{"uploadId": {initiated.UploadID}}
	published := false
	defer func() {
		if published {
			return
		}
		abortCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_, _ = c.doWrite(abortCtx, "abort multipart", func() (*http.Request, error) {
			return c.newSignedRequest(abortCtx, http.MethodDelete, key, query, nil)
		}, http.StatusNoContent, nil)
	}()

	parts := make([]s3CompletedPart, 0, (size-1)/partSize+1)
	for offset := int64(0); offset < size; offset += partSize {
		part := int64(len(parts) + 1)
		partQuery := url.Values{"uploadId": {initiated.UploadID}, "partNumber": {strconv.FormatInt(part, 10)}}
		length := min(partSize, size-offset)
		_, hash, err := hashS3Upload(ctx, src, offset, length)
		if err != nil {
			return err
		}
		// Sending a part again replaces it with the same bytes.
		resp, _, err := c.send(ctx, "upload part", s3MaxAttempts, func() (*http.Request, error) {
			return c.signRequest(ctx, http.MethodPut, key, partQuery, nil, s3UploadBody(src, offset, length), length, hash)
		})
		if err != nil {
			return err
		}
		if resp.StatusCode != http.StatusOK {
			err = parseS3Error(resp)
		}
		resp.Body.Close()
		if err != nil {
			return err
		}
		etag := resp.Header.Get("ETag")
		if etag == "" {
			return ErrUnavailable
		}
		parts = append(parts, s3CompletedPart{PartNumber: part, ETag: etag})
	}
	body, err := xml.Marshal(struct {
		XMLName xml.Name          `xml:"CompleteMultipartUpload"`
		Parts   []s3CompletedPart `xml:"Part"`
	}{Parts: parts})
	if err != nil {
		return err
	}
	completeHeaders := http.Header{"Content-Type": {"application/xml"}}
	if fallback {
		// Parts upload outside the lock. Only the compare and the publication
		// step need to be serialized with other Outpost writes to the key.
		unlock, err := c.lockKey(ctx, key)
		if err != nil {
			return err
		}
		defer unlock()
		if err := c.compareWriteState(ctx, key, match); err != nil {
			return err
		}
	} else {
		setS3WriteCondition(completeHeaders, match)
	}
	var complete struct {
		ETag    string   `xml:"ETag"`
		XMLName xml.Name `xml:"CompleteMultipartUploadResult"`
	}
	mutation := headers.Get("X-Amz-Meta-Outpost-Mutation")
	uncertain, err := c.readMultipartResponse(ctx, "complete multipart", s3MaxAttempts, func() (*http.Request, error) {
		return c.signedUpload(ctx, http.MethodPost, key, query, completeHeaders, bytes.NewReader(body), 0, int64(len(body)))
	}, c.recheckPut(ctx, key, match, mutation, fallback), &complete)
	if errors.Is(err, errS3WriteLanded) {
		published = true
		return nil
	}
	if err != nil {
		// A try that failed may have completed the upload, so a later try sees
		// NoSuchUpload or the condition refusing this write's own object.
		if uncertain && (errors.Is(err, ErrNotFound) || errors.Is(err, errS3Condition)) {
			err = c.settleUncertainWrite(ctx, key, mutation, err)
			published = err == nil
		}
		return err
	}
	published = complete.ETag != ""
	if !published {
		return ErrUnavailable
	}
	if fallback {
		return c.confirmMutation(ctx, key, mutation)
	}
	return nil
}

func (c *s3Client) readMultipartResponse(ctx context.Context, op string, attempts int, build func() (*http.Request, error), recheck func() error, result any) (uncertain bool, err error) {
	resp, uncertain, err := c.sendChecked(ctx, op, attempts, build, recheck)
	if err != nil {
		return uncertain, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusPreconditionFailed:
		return uncertain, errS3Condition
	case http.StatusConflict:
		return uncertain, errS3Conflict
	}
	if resp.StatusCode != http.StatusOK {
		return uncertain, parseS3Error(resp)
	}
	// S3 may return HTTP 200 before it detects a completion error. Validate
	// the XML root and result rather than relying on the status code alone.
	if err := xml.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(result); err != nil {
		return uncertain, errors.Join(ErrUnavailable, err)
	}
	return uncertain, nil
}

// errS3ConditionIgnored reports a provider that completed a multipart upload
// its condition should have refused.
var errS3ConditionIgnored = fmt.Errorf("%w: the S3 provider ignored a condition on multipart completion", ErrUnavailable)

// Compatible services can honor object PUT conditions while ignoring them
// on CompleteMultipartUpload. Verify both forms against a private probe key.
// A provider that completes either upload returns errS3ConditionIgnored.
func (c *s3Client) verifyMultipartConditions(ctx context.Context, key string, cleanupEnabled bool) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err := c.putObject(ctx, key, nil, 0, "", "", ""); err != nil && (cleanupEnabled || !errors.Is(err, errS3Condition)) {
		return err
	}
	if cleanupEnabled {
		defer func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			if meta, err := c.HeadObject(cleanup, key); err == nil && meta.ETag != "" {
				_ = c.deleteObject(cleanup, key, meta.ETag)
			}
		}()
	}
	data := bytes.NewReader([]byte("outpost"))
	for _, match := range []string{"", "outpost-condition-probe-nonexistent"} {
		err := c.putMultipart(ctx, key, data, data.Size(), match, nil)
		if err == nil {
			return errS3ConditionIgnored
		}
		if !errors.Is(err, errS3Condition) {
			return errors.Join(ErrUnavailable, err)
		}
	}
	return nil
}
