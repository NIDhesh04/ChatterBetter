package ws

import (
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	BinaryHeaderBytes = 8
	MaxFrameBytes     = 65536
	MaxPCMPayload     = MaxFrameBytes - BinaryHeaderBytes // 65528
	PCMSampleRateHz   = 16000
	PCMChannels       = 1
	PCMBitsPerSample  = 16
	SendChannelCap    = 64
)

var (
	ErrFrameTooLarge      = errors.New("frame exceeds 65536 bytes")
	ErrInvalidBinaryFrame = errors.New("invalid binary audio frame")
)

// BinaryAudioFrame represents a parsed 16kHz Int16 LE mono PCM frame.
type BinaryAudioFrame struct {
	SeqID   uint32
	StartMs uint32
	PCMData []byte
}

// ParseBinaryAudioFrame decodes the 8-byte little-endian binary header
// (uint32 seq_id + uint32 start_ms) followed by raw even-length Int16 PCM bytes.
func ParseBinaryAudioFrame(raw []byte) (BinaryAudioFrame, error) {
	if len(raw) > MaxFrameBytes {
		return BinaryAudioFrame{}, ErrFrameTooLarge
	}
	if len(raw) < BinaryHeaderBytes+2 || (len(raw)-BinaryHeaderBytes)%2 != 0 {
		return BinaryAudioFrame{}, fmt.Errorf("%w: length=%d", ErrInvalidBinaryFrame, len(raw))
	}
	return BinaryAudioFrame{
		SeqID:   binary.LittleEndian.Uint32(raw[0:4]),
		StartMs: binary.LittleEndian.Uint32(raw[4:8]),
		PCMData: raw[8:],
	}, nil
}

// EncodeBinaryAudioFrame builds a binary frame matching CONTRACTS.md Section 2.2.
func EncodeBinaryAudioFrame(seqID, startMs uint32, pcm []byte) ([]byte, error) {
	if len(pcm) == 0 || len(pcm)%2 != 0 || BinaryHeaderBytes+len(pcm) > MaxFrameBytes {
		return nil, ErrInvalidBinaryFrame
	}
	buf := make([]byte, BinaryHeaderBytes+len(pcm))
	binary.LittleEndian.PutUint32(buf[0:4], seqID)
	binary.LittleEndian.PutUint32(buf[4:8], startMs)
	copy(buf[8:], pcm)
	return buf, nil
}

// ClientEnvelope inspects the "type" discriminator of an incoming JSON text frame.
type ClientEnvelope struct {
	Type string `json:"type"`
}

// ChunkFrame matches CONTRACTS.md Section 2.3 Client -> Gateway chunk message.
type ChunkFrame struct {
	Type    string `json:"type"`
	SeqID   uint32 `json:"seq_id"`
	Speaker string `json:"speaker"`
	StartMs int32  `json:"start_ms"`
	EndMs   int32  `json:"end_ms"`
	Text    string `json:"text"`
	IsFinal bool   `json:"is_final"`
}

// EndStreamFrame matches CONTRACTS.md Section 2.3 Client -> Gateway end_stream message.
type EndStreamFrame struct {
	Type        string `json:"type"`
	TotalChunks uint32 `json:"total_chunks"`
	DurationMs  int32  `json:"duration_ms"`
}

// AckFrame matches CONTRACTS.md Section 2.3 Gateway -> Client ack message.
type AckFrame struct {
	Type         string `json:"type"`
	SeqID        uint32 `json:"seq_id"`
	ReceivedAtMs int64  `json:"received_at_ms"`
}

// StreamClosedFrame matches CONTRACTS.md Section 2.3 Gateway -> Client stream_closed message.
type StreamClosedFrame struct {
	Type        string `json:"type"`
	CallID      string `json:"call_id"`
	Status      string `json:"status"`
	TotalChunks uint32 `json:"total_chunks"`
	DurationMs  int32  `json:"duration_ms"`
}

// ErrorFrame matches CONTRACTS.md Section 2.3 Gateway -> Client error message.
type ErrorFrame struct {
	Type    string  `json:"type"`
	Code    string  `json:"code"`
	Message string  `json:"message"`
	SeqID   *uint32 `json:"seq_id,omitempty"`
	Fatal   bool    `json:"fatal"`
}
