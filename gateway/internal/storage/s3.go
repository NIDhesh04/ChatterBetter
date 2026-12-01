package storage

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net/url"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// ObjectStorage abstracts private audio uploads and short-lived presigned GET URLs.
type ObjectStorage interface {
	PutAudio(ctx context.Context, objectKey string, r io.Reader, size int64, contentType string) error
	PresignGetAudio(ctx context.Context, objectKey string, expiry time.Duration) (string, time.Time, error)
}

// MinIOStorage implements ObjectStorage against MinIO / S3 using separate internal
// upload and browser-reachable presign clients.
type MinIOStorage struct {
	client        *minio.Client
	presignClient *minio.Client
	bucket        string
}

// NewMinIOStorage constructs a MinIOStorage with explicit region configuration so
// presigning works offline without an outbound bucket-location lookup.
func NewMinIOStorage(endpoint, publicEndpoint, accessKey, secretKey, bucket, region string) (*MinIOStorage, error) {
	if bucket == "" {
		return nil, fmt.Errorf("s3 bucket is required")
	}
	if region == "" {
		region = "us-east-1"
	}

	internalHost, internalSSL, err := parseEndpoint(endpoint)
	if err != nil {
		return nil, fmt.Errorf("parse s3 endpoint: %w", err)
	}
	client, err := minio.New(internalHost, &minio.Options{
		Creds:        credentials.NewStaticV4(accessKey, secretKey, ""),
		Secure:       internalSSL,
		Region:       region,
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		return nil, fmt.Errorf("create minio client: %w", err)
	}

	presignClient := client
	if publicEndpoint != "" && publicEndpoint != endpoint {
		pubHost, pubSSL, err := parseEndpoint(publicEndpoint)
		if err != nil {
			return nil, fmt.Errorf("parse s3 public endpoint: %w", err)
		}
		presignClient, err = minio.New(pubHost, &minio.Options{
			Creds:        credentials.NewStaticV4(accessKey, secretKey, ""),
			Secure:       pubSSL,
			Region:       region,
			BucketLookup: minio.BucketLookupPath,
		})
		if err != nil {
			return nil, fmt.Errorf("create minio presign client: %w", err)
		}
	}

	return &MinIOStorage{
		client:        client,
		presignClient: presignClient,
		bucket:        bucket,
	}, nil
}

// EnsureBucket verifies that the configured private bucket exists, creating it if missing.
func (s *MinIOStorage) EnsureBucket(ctx context.Context) error {
	exists, err := s.client.BucketExists(ctx, s.bucket)
	if err != nil {
		return fmt.Errorf("check bucket exists: %w", err)
	}
	if !exists {
		if err := s.client.MakeBucket(ctx, s.bucket, minio.MakeBucketOptions{}); err != nil {
			return fmt.Errorf("make bucket: %w", err)
		}
	}
	return nil
}

// PutAudio uploads a private audio object into MinIO/S3.
func (s *MinIOStorage) PutAudio(ctx context.Context, objectKey string, r io.Reader, size int64, contentType string) error {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	_, err := s.client.PutObject(ctx, s.bucket, objectKey, r, size, minio.PutObjectOptions{
		ContentType: contentType,
	})
	if err != nil {
		return fmt.Errorf("put audio %q: %w", objectKey, err)
	}
	return nil
}

// PresignGetAudio generates a time-limited presigned GET URL for an audio object.
func (s *MinIOStorage) PresignGetAudio(ctx context.Context, objectKey string, expiry time.Duration) (string, time.Time, error) {
	if expiry <= 0 {
		expiry = 15 * time.Minute
	}
	reqParams := make(url.Values)
	u, err := s.presignClient.PresignedGetObject(ctx, s.bucket, objectKey, expiry, reqParams)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("presign audio %q: %w", objectKey, err)
	}
	return u.String(), time.Now().UTC().Add(expiry), nil
}

func parseEndpoint(raw string) (string, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false, fmt.Errorf("empty endpoint")
	}
	if !strings.Contains(trimmed, "://") {
		return strings.TrimRight(trimmed, "/"), false, nil
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", false, err
	}
	if u.Host == "" {
		return "", false, fmt.Errorf("missing host in endpoint %q", raw)
	}
	return u.Host, strings.EqualFold(u.Scheme, "https"), nil
}

// WrapPCMAsWAV prepends a standard 44-byte RIFF/WAVE header onto raw linear PCM bytes
// so browsers (WaveSurfer.js) and FFmpeg can decode streamed 16kHz mono PCM directly.
func WrapPCMAsWAV(pcm []byte, sampleRate uint32, channels, bitsPerSample uint16) []byte {
	byteRate := sampleRate * uint32(channels) * uint32(bitsPerSample) / 8
	blockAlign := channels * bitsPerSample / 8
	dataSize := uint32(len(pcm))

	var buf bytes.Buffer
	buf.Grow(44 + len(pcm))

	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36)+dataSize)
	buf.WriteString("WAVE")

	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16)) // PCM subchunk size
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))  // AudioFormat = PCM
	_ = binary.Write(&buf, binary.LittleEndian, channels)
	_ = binary.Write(&buf, binary.LittleEndian, sampleRate)
	_ = binary.Write(&buf, binary.LittleEndian, byteRate)
	_ = binary.Write(&buf, binary.LittleEndian, blockAlign)
	_ = binary.Write(&buf, binary.LittleEndian, bitsPerSample)

	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, dataSize)
	buf.Write(pcm)

	return buf.Bytes()
}
