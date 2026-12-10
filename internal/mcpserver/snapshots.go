package mcpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
)

func (s *Server) snapshotTools() {
	add(s, "snapshots", "Snapshots", "The saved snapshots (stored device reads): name, device, time, paths, number of leaves, note.",
		func(context.Context, struct{}) (any, error) {
			list, err := s.svc.Snapshots().List()
			if err != nil {
				return nil, err
			}
			var b strings.Builder
			for _, m := range list {
				fmt.Fprintf(&b, "%s: %s %s, %d leaves, %s %s", m.Name, m.Device, m.Time.Local().Format("2006-01-02T15:04:05"), m.Leaves, m.Type, strings.Join(m.Paths, " "))
				if m.Note != "" {
					b.WriteString(" — " + m.Note)
				}
				b.WriteByte('\n')
			}
			if b.Len() == 0 {
				return "no snapshots", nil
			}
			return b.String(), nil
		})

	type diffIn struct {
		TargetIn
		A      string   `json:"a" jsonschema:"a snapshot's name"`
		B      string   `json:"b,omitempty" jsonschema:"the snapshot to compare with; empty: the device now (give connection or device)"`
		Ignore []string `json:"ignore,omitempty" jsonschema:"skip paths containing these fragments, e.g. statistics, current-datetime"`
	}
	add(s, "snapshot_diff", "Compare snapshots", "Compares a snapshot with another one, or with the device now (the same paths read again, read-only): added, removed and changed leaves.",
		func(ctx context.Context, in diffIn) (any, error) {
			id := ""
			if in.B == "" {
				var err error
				if id, err = s.session(ctx, in.TargetIn); err != nil {
					return nil, err
				}
			}
			d, err := s.svc.CompareSnapshot(ctx, in.A, in.B, id, in.Ignore)
			if err != nil {
				return nil, err
			}
			var b strings.Builder
			fmt.Fprintf(&b, "added %d, removed %d, changed %d, unchanged %d\n", d.Added, d.Removed, d.Changed, d.Unchanged)
			val := func(v any) string { x, _ := json.Marshal(v); return string(x) }
			for _, c := range d.Changes {
				switch c.Kind {
				case "added":
					fmt.Fprintf(&b, "+ %s = %s\n", c.Path, val(c.After))
				case "removed":
					fmt.Fprintf(&b, "- %s = %s\n", c.Path, val(c.Before))
				default:
					fmt.Fprintf(&b, "~ %s: %s → %s\n", c.Path, val(c.Before), val(c.After))
				}
			}
			return b.String(), nil
		})
}

// audit appends one JSON line per tool call: when, which tool, its arguments
// (no tool takes a secret), how long, and the error if any.
func (s *Server) audit(tool string, in any, start time.Time, err error) {
	if s.opts.AuditFile == "" {
		return
	}
	e := map[string]any{"time": start.UTC().Format(time.RFC3339), "tool": tool, "args": in, "ms": time.Since(start).Milliseconds()}
	if err != nil {
		e["error"] = apperr.As(err).Error()
	}
	line, _ := json.Marshal(e)
	s.auditMu.Lock()
	defer s.auditMu.Unlock()
	if mkErr := os.MkdirAll(filepath.Dir(s.opts.AuditFile), 0o700); mkErr != nil {
		return
	}
	f, ferr := os.OpenFile(s.opts.AuditFile, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if ferr != nil {
		return
	}
	defer f.Close()
	f.Write(append(line, '\n'))
}

// DefaultAuditFile is <user config dir>/canopy/mcp-audit.log (or
// $CANOPY_CONFIG_DIR/mcp-audit.log).
func DefaultAuditFile() string {
	dir := os.Getenv("CANOPY_CONFIG_DIR")
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			base = "."
		}
		dir = filepath.Join(base, "canopy")
	}
	return filepath.Join(dir, "mcp-audit.log")
}
