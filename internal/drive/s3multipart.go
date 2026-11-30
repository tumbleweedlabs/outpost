package drive

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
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
	start, err := c.newSignedRequest(ctx, http.MethodPost, key, url.Values{"uploads": {""}}, headers)
	if err != nil {
		return err
	}
	var initiated struct {
		XMLName  xml.Name `xml:"InitiateMultipartUploadResult"`
		UploadID string   `xml:"UploadId"`
	}
	if err := c.readMultipartResponse(start, &initiated); err != nil {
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
		req, err := c.newSignedRequest(abortCtx, http.MethodDelete, key, query, nil)
		if err == nil {
			_ = c.doWrite(req, http.StatusNoContent)
		}
	}()

	parts := make([]s3CompletedPart, 0, (size-1)/partSize+1)
	for offset := int64(0); offset < size; offset += partSize {
		part := int64(len(parts) + 1)
		partQuery := url.Values{"uploadId": {initiated.UploadID}, "partNumber": {strconv.FormatInt(part, 10)}}
		req, err := c.signedUpload(ctx, http.MethodPut, key, partQuery, nil, src, offset, min(partSize, size-offset))
		if err != nil {
			return err
		}
		resp, err := c.httpClient.Do(req)
		if err != nil {
			return errors.Join(ErrUnavailable, err)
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
	request, err := c.signedUpload(ctx, http.MethodPost, key, query, completeHeaders, bytes.NewReader(body), 0, int64(len(body)))
	if err != nil {
		return err
	}
	var complete struct {
		ETag    string   `xml:"ETag"`
		XMLName xml.Name `xml:"CompleteMultipartUploadResult"`
	}
	if err := c.readMultipartResponse(request, &complete); err != nil {
		return err
	}
	published = complete.ETag != ""
	if !published {
		return ErrUnavailable
	}
	if fallback {
		return c.confirmMutation(ctx, key, headers.Get("X-Amz-Meta-Outpost-Mutation"))
	}
	return nil
}

func (c *s3Client) readMultipartResponse(req *http.Request, result any) error {
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return errors.Join(ErrUnavailable, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusPreconditionFailed || resp.StatusCode == http.StatusConflict {
		return errS3Condition
	}
	if resp.StatusCode != http.StatusOK {
		return parseS3Error(resp)
	}
	// S3 may return HTTP 200 before it detects a completion error. Validate
	// the XML root and result rather than relying on the status code alone.
	if err := xml.NewDecoder(io.LimitReader(resp.Body, 32<<10)).Decode(result); err != nil {
		return errors.Join(ErrUnavailable, err)
	}
	return nil
}

// Compatible services can honor object PUT conditions while ignoring them
// on CompleteMultipartUpload. Verify both forms against a private probe key.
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
		if err := c.putMultipart(ctx, key, data, data.Size(), match, nil); !errors.Is(err, errS3Condition) {
			return errors.Join(ErrUnavailable, err)
		}
	}
	return nil
}
