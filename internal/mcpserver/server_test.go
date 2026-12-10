package mcpserver

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/topology"
)

// readTools is every tool the server may offer. A new tool must be added here
// on purpose: the server is read-only, and this list is where that is checked.
var readTools = []string{
	"clusters", "devices", "resources", "resource", "topology_summary", "topology_query", "trace", "verify",
	"connections", "capabilities", "get", "schema_load", "schema_search", "schema_node",
	"snapshots", "snapshot_diff",
}

func client(t *testing.T, s *Server) *sdk.ClientSession {
	t.Helper()
	ct, st := sdk.NewInMemoryTransports()
	ctx := context.Background()
	if _, err := s.SDK().Connect(ctx, st, nil); err != nil {
		t.Fatal(err)
	}
	cs, err := sdk.NewClient(&sdk.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, ct, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cs.Close() })
	return cs
}

func text(t *testing.T, r *sdk.CallToolResult) string {
	t.Helper()
	var b strings.Builder
	for _, c := range r.Content {
		if tc, ok := c.(*sdk.TextContent); ok {
			b.WriteString(tc.Text)
		}
	}
	return b.String()
}

func TestToolsAreReadOnly(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	s := New(app.New(nil), Options{})
	got := s.Tools()
	if !slices.Equal(got, readTools) {
		t.Fatalf("tools = %v\nwant %v (a new tool must be read-only and listed in readTools)", got, readTools)
	}
	res, err := client(t, s).ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Tools) != len(readTools) {
		t.Fatalf("listed %d tools", len(res.Tools))
	}
	for _, x := range res.Tools {
		if x.Annotations == nil || !x.Annotations.ReadOnlyHint || x.Description == "" {
			t.Errorf("%s: annotations %+v, description %q", x.Name, x.Annotations, x.Description)
		}
		for _, w := range []string{"password", "token", "secret"} {
			if b, _ := x.InputSchema.(map[string]any); b != nil {
				if props, _ := b["properties"].(map[string]any); props != nil {
					for k := range props {
						if strings.Contains(strings.ToLower(k), w) {
							t.Errorf("%s takes %q", x.Name, k)
						}
					}
				}
			}
		}
	}
}

func TestCallsAndAudit(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CANOPY_CONFIG_DIR", dir)
	audit := filepath.Join(dir, "mcp-audit.log")
	cs := client(t, New(app.New(nil), Options{AuditFile: audit}))
	ctx := context.Background()

	r, err := cs.CallTool(ctx, &sdk.CallToolParams{Name: "snapshots", Arguments: map[string]any{}})
	if err != nil || r.IsError || text(t, r) != "no snapshots" {
		t.Fatalf("snapshots = %v %+v %q", err, r, text(t, r))
	}
	// no models loaded: a tool error with Canopy's message, not a protocol error
	r, err = cs.CallTool(ctx, &sdk.CallToolParams{Name: "schema_search", Arguments: map[string]any{"query": "interface"}})
	if err != nil || !r.IsError || text(t, r) == "" {
		t.Fatalf("schema_search = %v %+v", err, r)
	}
	r, err = cs.CallTool(ctx, &sdk.CallToolParams{Name: "get", Arguments: map[string]any{"paths": []string{"/system"}}})
	if err != nil || !r.IsError || !strings.Contains(text(t, r), "give connection") {
		t.Fatalf("get without a target = %v %q", err, text(t, r))
	}
	b, err := os.ReadFile(audit)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 3 || !strings.Contains(lines[0], `"tool":"snapshots"`) || !strings.Contains(lines[2], `"error"`) {
		t.Errorf("audit = %s", b)
	}
}

func TestInstructionsPointToTheCLI(t *testing.T) {
	t.Setenv("WSL_DISTRO_NAME", "Ubuntu")
	got := instructions()
	for _, want := range []string{cliDoc, "--output json --non-interactive", "wsl.exe -d Ubuntu -- ", "explicit approval"} {
		if !strings.Contains(got, want) {
			t.Errorf("instructions lack %q:\n%s", want, got)
		}
	}
}

func TestCapped(t *testing.T) {
	s := &Server{opts: Options{MaxBytes: 10}}
	if got := s.capped("short"); got != "short" {
		t.Errorf("short = %q", got)
	}
	got := s.capped(strings.Repeat("é", 20))
	if !strings.Contains(got, "cut at") || !strings.HasPrefix(got, "éééé") || strings.ContainsRune(strings.SplitN(got, "\n", 2)[0], '\uFFFD') {
		t.Errorf("long = %q", got)
	}
}

func TestMatchLabels(t *testing.T) {
	l := map[string]string{"role": "leaf", "az": "az1"}
	for sel, want := range map[string]bool{"": true, "role=leaf": true, "role=leaf, az": true, "role=spine": false, "rack": false} {
		if got := matchLabels(l, sel); got != want {
			t.Errorf("%q: %v", sel, got)
		}
	}
}

func TestSummaryAndQuery(t *testing.T) {
	g := &topology.Graph{
		Devices: []*topology.Device{{ID: "lab/leaf01", Name: "leaf01", Ready: "True"}, {ID: "lab/spine01", Name: "spine01", Ready: "False", Phase: "Pending"}},
		Links: []*topology.Link{
			{A: topology.Endpoint{Node: "lab/leaf01", Port: "eth1/1"}, B: topology.Endpoint{Node: "lab/spine01", Port: "eth1/1"}, State: topology.LinkVerified},
			{A: topology.Endpoint{Node: "lab/leaf01", Port: "eth1/2"}, B: topology.Endpoint{Node: "ext:dci01", Port: "e1"}, State: topology.LinkMismatch, Detail: "LLDP sees rtr9"},
		},
		Sessions: []*topology.Session{
			{Proto: "isis", A: topology.SessionEnd{Node: "lab/leaf01", Port: "eth1/1"}, B: topology.SessionEnd{Node: "lab/spine01", Port: "eth1/1"}, State: topology.SessionInferred},
			{Proto: "bgp", A: topology.SessionEnd{Node: "lab/leaf01", Address: "10.0.0.1"}, B: topology.SessionEnd{Node: "lab/spine01", Address: "10.0.0.2"}, State: topology.SessionDown, Detail: "Idle"},
		},
		Resources: []*topology.Resource{{Kind: "ISIS", Namespace: "lab", Name: "leaf01-isis", Device: "lab/leaf01", Ready: "False", Message: "set failed"}},
	}
	sum := summary(g, "kind-lab")
	for _, want := range []string{"links (2): mismatch 1, verified 1", "link leaf01 eth1/2 — dci01 e1: mismatch — LLDP sees rtr9", "BGP leaf01 10.0.0.1 — spine01 10.0.0.2: down — Idle",
		"ISIS/leaf01-isis not ready — set failed", "Device spine01 ready=False"} {
		if !strings.Contains(sum, want) {
			t.Errorf("summary lacks %q:\n%s", want, sum)
		}
	}
	if strings.Contains(sum, "ISIS leaf01 eth1/1") {
		t.Errorf("an inferred adjacency is no problem:\n%s", sum)
	}
	q, err := query(g, "sessions", "", "isis", "", "")
	if err != nil || strings.TrimSpace(q.(string)) != "ISIS leaf01 eth1/1 — spine01 eth1/1: inferred" {
		t.Errorf("isis sessions = %v %q", err, q)
	}
	if q, _ := query(g, "links", "mismatch", "", "dci", ""); !strings.Contains(q.(string), "dci01") || strings.Contains(q.(string), "verified") {
		t.Errorf("mismatched links = %q", q)
	}
	if _, err := query(g, "nonsense", "", "", "", ""); err == nil {
		t.Error("unknown what: no error")
	}
}
