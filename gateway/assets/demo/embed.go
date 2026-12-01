package demo

import "embed"

// Files holds the pre-generated 16kHz mono neural-voice WAV fixtures for Demo Mode.
//
//go:embed *.wav
var Files embed.FS
