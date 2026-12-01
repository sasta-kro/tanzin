// Package media owns the playback delivery policy: which source bytes stream
// untouched and which are converted on demand, plus the global bound on live
// conversions. The pinned engine (Navidrome 0.65.0) applies no concurrency
// limit of its own and caps transcode bitrate at 320 kbps without raising it
// above the source, so Tanzin enforces the bound here and never requests a
// target above the source bitrate.
package media

import (
	"regexp"
	"strings"

	genapi "tanzin/api/gen/api"
)

// StandardCeilingKbps and DataSaverCeilingKbps are the bitrate ceilings of
// the transcoded quality modes, approximately 128 and 64 kbps per the
// product contract.
const (
	StandardCeilingKbps   = 128
	DataSaverCeilingKbps  = 64
	ConversionOutputCodec = "mp3"
)

// originalFallbackCeilingKbps bounds the conversion ceiling when Original
// must fall back for a source the client cannot play: conversion preserves
// the source bitrate up to the engine's 320 kbps cap and never raises it.
const originalFallbackCeilingKbps = 320

// acceptTokenShape bounds every declared client format to a short lowercase
// token. Anything else in the capability hint is ignored, so the hint can
// never smuggle query material into the upstream request.
var acceptTokenShape = regexp.MustCompile(`^[a-z0-9]{1,8}$`)

const maxAcceptTokens = 16

// mp3BaselineAccept is the capability baseline when a request carries no
// accept hint: MP3 plays everywhere Tanzin targets. Original mode without a
// hint streams the source untouched, matching the original passthrough
// contract for plain API clients.
var mp3BaselineAccept = []string{"mp3"}

// Source is the engine-reported shape of the track being delivered.
type Source struct {
	Format     string // container suffix reported by the engine, e.g. flac
	BitRateKbps int   // source bitrate, 0 when the engine reports none
}

// Reason explains a conversion decision.
type Reason string

const (
	ReasonSourceFormat   Reason = "source-format"
	ReasonQualityCeiling Reason = "quality-ceiling"
)

// Decision is the delivery plan for one track in one quality mode.
type Decision struct {
	Direct            bool
	Reason            Reason  // set when not Direct
	OutputFormat      string  // set when not Direct
	OutputBitRateKbps int     // set when not Direct; never above the source bitrate
	RangeCeilingKbps  int     // maxBitRate sent upstream when not Direct; 0 when Direct
}

// Ceiling returns the bitrate ceiling of a transcodable quality mode. Original
// is not transcodable and returns false: it never degrades a playable source.
func Ceiling(quality genapi.QualityMode) (int, bool) {
	switch quality {
	case genapi.Standard:
		return StandardCeilingKbps, true
	case genapi.Datasaver:
		return DataSaverCeilingKbps, true
	default:
		return 0, false
	}
}

// ParseAccept reads the client capability hint. Each comma-separated token is
// lowercased and validated against the accept token shape; invalid tokens are
// dropped and the token count is capped. A hint with no valid tokens equals a
// missing hint.
func ParseAccept(raw string) ([]string, bool) {
	accepted := make([]string, 0, maxAcceptTokens)
	for _, token := range strings.Split(raw, ",") {
		token = strings.ToLower(strings.TrimSpace(token))
		if acceptTokenShape.MatchString(token) && !contains(accepted, token) && len(accepted) < maxAcceptTokens {
			accepted = append(accepted, token)
		}
	}
	if len(accepted) == 0 {
		return nil, false
	}
	return accepted, true
}

// Decide maps one source and one quality mode to the delivery plan. accepted
// is the validated capability hint; known reports whether the request
// declared one at all.
func Decide(quality genapi.QualityMode, source Source, accepted []string, known bool) Decision {
	sourceFormat := strings.ToLower(source.Format)

	// Original keeps playable sources untouched. Without a capability hint it
	// streams every source, preserving the passthrough contract for plain API
	// clients. A declared capability set that excludes the source triggers
	// the compatible fallback conversion.
	if quality == genapi.Original {
		if !known || contains(accepted, sourceFormat) {
			return Decision{Direct: true}
		}
		return conversionDecision(source, minPositive(source.BitRateKbps, originalFallbackCeilingKbps), ReasonSourceFormat)
	}

	ceiling, _ := Ceiling(quality)
	formats := mp3BaselineAccept
	if known {
		formats = accepted
	}
	formatOK := contains(formats, sourceFormat)
	// A source is only delivered directly when the client plays its format
	// and the engine reports a bitrate that proves it sits within the
	// ceiling. An unknown bitrate cannot prove the ceiling, so it converts;
	// the engine then applies the ceiling without upsampling.
	bitrateOK := source.BitRateKbps > 0 && source.BitRateKbps <= ceiling
	if formatOK && bitrateOK {
		return Decision{Direct: true}
	}
	reason := ReasonQualityCeiling
	if !formatOK {
		reason = ReasonSourceFormat
	}
	return conversionDecision(source, ceiling, reason)
}

// conversionDecision builds the converted plan. The upstream ceiling never
// exceeds the source bitrate, so conversion never simulates quality the
// source does not carry.
func conversionDecision(source Source, ceilingKbps int, reason Reason) Decision {
	target := source.BitRateKbps
	if target <= 0 || target > ceilingKbps {
		target = ceilingKbps
	}
	return Decision{
		Direct:            false,
		Reason:            reason,
		OutputFormat:      ConversionOutputCodec,
		OutputBitRateKbps: target,
		RangeCeilingKbps:  target,
	}
}

func minPositive(value, ceiling int) int {
	if value <= 0 {
		return ceiling
	}
	if value > ceiling {
		return ceiling
	}
	return value
}

func contains(values []string, needle string) bool {
	for _, value := range values {
		if value == needle {
			return true
		}
	}
	return false
}
