package media

import (
	"testing"

	genapi "tanzin/api/gen/api"
)

func TestDecideDirectAndConverted(t *testing.T) {
	type source struct {
		format  string
		bitrate int
	}
	cases := []struct {
		name        string
		quality     genapi.QualityMode
		source      source
		accepted    []string
		known       bool
		wantDirect  bool
		wantReason  Reason
		wantCeiling int
		wantOutBR   int
	}{
		{
			name:       "original without hint passes through any source",
			quality:    genapi.Original,
			source:     source{"flac", 330},
			known:      false,
			wantDirect: true,
		},
		{
			name:        "original with hint excluding the source converts at source bitrate",
			quality:     genapi.Original,
			source:      source{"flac", 330},
			accepted:    []string{"mp3"},
			known:       true,
			wantReason:  ReasonSourceFormat,
			wantCeiling: 320,
			wantOutBR:   320,
		},
		{
			name:       "original with hint including the source is direct",
			quality:    genapi.Original,
			source:     source{"mp3", 128},
			accepted:   []string{"mp3", "flac"},
			known:      true,
			wantDirect: true,
		},
		{
			name:        "original fallback never raises a low source bitrate",
			quality:     genapi.Original,
			source:      source{"wma", 96},
			accepted:    []string{"mp3"},
			known:       true,
			wantReason:  ReasonSourceFormat,
			wantCeiling: 96,
			wantOutBR:   96,
		},
		{
			name:       "standard within ceiling is direct",
			quality:    genapi.Standard,
			source:     source{"mp3", 128},
			known:      false,
			wantDirect: true,
		},
		{
			name:        "standard above ceiling converts",
			quality:     genapi.Standard,
			source:      source{"mp3", 320},
			known:       false,
			wantReason:  ReasonQualityCeiling,
			wantCeiling: 128,
			wantOutBR:   128,
		},
		{
			name:        "standard converts unsupported format even below ceiling",
			quality:     genapi.Standard,
			source:      source{"opus", 96},
			accepted:    []string{"mp3"},
			known:       true,
			wantReason:  ReasonSourceFormat,
			wantCeiling: 96,
			wantOutBR:   96,
		},
		{
			name:        "data saver converts a standard rate source",
			quality:     genapi.Datasaver,
			source:      source{"mp3", 128},
			known:       false,
			wantReason:  ReasonQualityCeiling,
			wantCeiling: 64,
			wantOutBR:   64,
		},
		{
			name:       "data saver keeps a source already within the ceiling",
			quality:    genapi.Datasaver,
			source:     source{"mp3", 64},
			known:      false,
			wantDirect: true,
		},
		{
			name:        "standard converts an unknown bitrate rather than guess the ceiling",
			quality:     genapi.Standard,
			source:      source{"mp3", 0},
			accepted:    []string{"mp3"},
			known:       true,
			wantReason:  ReasonQualityCeiling,
			wantCeiling: 128,
			wantOutBR:   128,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			decision := Decide(tc.quality, Source{Format: tc.source.format, BitRateKbps: tc.source.bitrate}, tc.accepted, tc.known)
			if decision.Direct != tc.wantDirect {
				t.Fatalf("Direct = %v, want %v", decision.Direct, tc.wantDirect)
			}
			if tc.wantDirect {
				return
			}
			if decision.Reason != tc.wantReason {
				t.Fatalf("Reason = %q, want %q", decision.Reason, tc.wantReason)
			}
			if decision.OutputFormat != ConversionOutputCodec {
				t.Fatalf("OutputFormat = %q, want %q", decision.OutputFormat, ConversionOutputCodec)
			}
			if decision.RangeCeilingKbps != tc.wantCeiling {
				t.Fatalf("RangeCeilingKbps = %d, want %d", decision.RangeCeilingKbps, tc.wantCeiling)
			}
			if decision.OutputBitRateKbps != tc.wantOutBR {
				t.Fatalf("OutputBitRateKbps = %d, want %d", decision.OutputBitRateKbps, tc.wantOutBR)
			}
		})
	}
}

func TestCeilingRejectsOriginal(t *testing.T) {
	if _, ok := Ceiling(genapi.Original); ok {
		t.Fatal("Original must not be transcodable")
	}
	if ceiling, ok := Ceiling(genapi.Standard); !ok || ceiling != StandardCeilingKbps {
		t.Fatalf("Standard ceiling = %d ok=%v", ceiling, ok)
	}
	if ceiling, ok := Ceiling(genapi.Datasaver); !ok || ceiling != DataSaverCeilingKbps {
		t.Fatalf("Data saver ceiling = %d ok=%v", ceiling, ok)
	}
}

func TestParseAccept(t *testing.T) {
	accepted, known := ParseAccept("mp3, FLAC, aac,,  opus")
	if !known {
		t.Fatal("a hint with valid tokens must count as known")
	}
	if len(accepted) != 4 || accepted[0] != "mp3" || accepted[1] != "flac" || accepted[2] != "aac" || accepted[3] != "opus" {
		t.Fatalf("unexpected accepted set: %v", accepted)
	}

	if accepted, known := ParseAccept(""); accepted != nil || known {
		t.Fatalf("empty hint must be unknown, got %v known=%v", accepted, known)
	}
	if accepted, known := ParseAccept("x-flac!!"); accepted != nil || known {
		t.Fatalf("invalid tokens must yield an unknown hint, got %v known=%v", accepted, known)
	}

	many := "a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s"
	accepted, _ = ParseAccept(many)
	if len(accepted) != maxAcceptTokens {
		t.Fatalf("expected the token count cap %d, got %d", maxAcceptTokens, len(accepted))
	}
}

func TestConversionLimiterBoundsAndReleases(t *testing.T) {
	limiter := NewConversionLimiter(2)
	if !limiter.TryAcquire() || !limiter.TryAcquire() {
		t.Fatal("expected two acquisitions within the bound")
	}
	if limiter.TryAcquire() {
		t.Fatal("acquisition beyond the bound must fail")
	}
	if limiter.Active() != 2 || limiter.Limit() != 2 {
		t.Fatalf("active=%d limit=%d", limiter.Active(), limiter.Limit())
	}
	limiter.Release()
	if limiter.Active() != 1 {
		t.Fatalf("release did not free the slot: active=%d", limiter.Active())
	}
	if !limiter.TryAcquire() {
		t.Fatal("retry after release must succeed")
	}
	limiter.Release()
	limiter.Release()
	if limiter.Active() != 0 {
		t.Fatal("limiter went negative")
	}
}

func TestConversionLimiterFloor(t *testing.T) {
	if limiter := NewConversionLimiter(0); limiter.Limit() != 1 {
		t.Fatalf("limit must stay at least 1, got %d", limiter.Limit())
	}
}
