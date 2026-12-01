package main

import (
	"bytes"
	"strings"
	"testing"
)

func TestWSDeflateRoundTrip(t *testing.T) {
	raw := []byte(strings.Repeat("\x1b[38;2;140;180;255m│ [⠋] Zellij status bar row  running                    │\r\n", 40))
	compressed, ok := deflatePayload(raw)
	if !ok {
		t.Fatalf("expected ANSI TUI payload to compress")
	}
	if len(compressed) >= len(raw)/5 {
		t.Fatalf("expected >80%% compression on ANSI TUI payload, got %d/%d bytes", len(compressed), len(raw))
	}
	inflated, err := inflatePayload(compressed)
	if err != nil {
		t.Fatalf("inflatePayload failed: %v", err)
	}
	if !bytes.Equal(inflated, raw) {
		t.Fatalf("round-trip mismatch: got %d bytes, want %d bytes", len(inflated), len(raw))
	}
}
