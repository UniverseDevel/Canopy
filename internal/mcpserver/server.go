// Package mcpserver is Canopy's MCP server: read-only tools over the same
// service layer as the CLI and the web UI, for AI assistants (Claude Code and
// other MCP clients). It speaks MCP over stdio.
//
// Read-only is enforced by construction: only read tools are registered; no
// gNMI Set, no applying or deleting cluster objects, no proxy changes, no
// saving connections or passwords. Credentials come from Canopy's own stores
// (the OS keychain or the encrypted password file, the Devices' Secrets) and
// are never accepted or returned by a tool.
package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/buildinfo"
)

// DefaultMaxBytes caps a tool's answer; longer answers are cut and say so.
const DefaultMaxBytes = 50_000

// Options configure the server.
type Options struct {
	// Defaults fill a cluster's settings where the saved cluster leaves them
	// empty (canopy mcp --kubeconfig, --context, --operator-jump).
	Defaults app.OperatorOptions
	// MaxBytes caps each answer (DefaultMaxBytes when 0).
	MaxBytes int
	// AuditFile receives one JSON line per tool call ("" for none).
	AuditFile string
}

// Server is the MCP server.
type Server struct {
	svc  *app.Service
	opts Options
	srv  *sdk.Server
	// tools lists the registered tool names, in order (tests check that none writes).
	tools []string

	mu       sync.Mutex
	sessions map[string]string // target key -> app session ID
	auditMu  sync.Mutex
}

// New builds the server with every tool registered.
func New(svc *app.Service, o Options) *Server {
	if o.MaxBytes <= 0 {
		o.MaxBytes = DefaultMaxBytes
	}
	s := &Server{svc: svc, opts: o, sessions: map[string]string{}}
	s.srv = sdk.NewServer(&sdk.Implementation{Name: "canopy", Title: "Canopy", Version: buildinfo.Get().Version},
		&sdk.ServerOptions{Instructions: instructions()})
	s.clusterTools()
	s.deviceTools()
	s.snapshotTools()
	return s
}

// cliDoc is the CLI guide for agents: what the canopy command does beyond
// these tools and how to run it.
const cliDoc = "https://github.com/UniverseDevel/Canopy/blob/main/docs/MCP.md#the-cli-for-everything-else"

// instructions tell the agent what the server is for and where everything
// else is: the canopy CLI, named the way the agent can start it.
func instructions() string {
	return `Canopy: read-only access to network-operator clusters (Devices, their resources, the derived topology, path traces) and to network devices over gNMI (capabilities, Get, YANG schema), plus saved snapshots.
Start with clusters, then devices or topology_summary. Answers are capped; narrow them with the tools' filters. Nothing here changes a cluster or a device.

Everything else is the canopy CLI (the same program): gNMI Set, pausing and resuming resources, proxies, saved connections, fixtures, model downloads. Run it as ` + cliCommand() + ` <command> --output json --non-interactive; "help <command>" lists the flags. Change a device or a cluster only with the user's explicit approval of that change, and only on lab devices. Guide: ` + cliDoc
}

// cliCommand is how to start this binary: its path, and inside WSL the
// wsl.exe prefix for an agent running on Windows.
func cliCommand() string {
	exe, err := os.Executable()
	if err != nil {
		return "canopy"
	}
	if d := os.Getenv("WSL_DISTRO_NAME"); d != "" {
		return fmt.Sprintf("%s (from Windows: wsl.exe -d %s -- %s)", exe, d, exe)
	}
	return exe
}

// Run serves MCP over stdin and stdout until the client disconnects.
func (s *Server) Run(ctx context.Context) error {
	defer s.svc.Close()
	return s.srv.Run(ctx, &sdk.StdioTransport{})
}

// Tools lists the registered tool names.
func (s *Server) Tools() []string { return append([]string(nil), s.tools...) }

// SDK returns the underlying server (for in-memory transports in tests).
func (s *Server) SDK() *sdk.Server { return s.srv }

// add registers a read-only tool. fn returns a string (sent as is) or any
// other value (sent as JSON).
func add[In any](s *Server, name, title, desc string, fn func(context.Context, In) (any, error)) {
	s.tools = append(s.tools, name)
	open := true
	sdk.AddTool(s.srv, &sdk.Tool{Name: name, Title: title, Description: desc,
		Annotations: &sdk.ToolAnnotations{Title: title, ReadOnlyHint: true, IdempotentHint: true, OpenWorldHint: &open}},
		func(ctx context.Context, _ *sdk.CallToolRequest, in In) (*sdk.CallToolResult, any, error) {
			start := time.Now()
			out, err := fn(ctx, in)
			s.audit(name, in, start, err)
			if err != nil {
				return &sdk.CallToolResult{IsError: true, Content: []sdk.Content{&sdk.TextContent{Text: errText(err)}}}, nil, nil
			}
			return &sdk.CallToolResult{Content: []sdk.Content{&sdk.TextContent{Text: s.capped(render(out))}}}, nil, nil
		})
}

func render(v any) string {
	if t, ok := v.(string); ok {
		return t
	}
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return fmt.Sprintf("can't encode the answer: %v", err)
	}
	return strings.TrimSpace(b.String())
}

func (s *Server) capped(t string) string {
	if len(t) <= s.opts.MaxBytes {
		return t
	}
	cut := t[:s.opts.MaxBytes]
	for len(cut) > 0 && !utf8Start(cut[len(cut)-1]) {
		cut = cut[:len(cut)-1]
	}
	if len(cut) > 0 {
		cut = cut[:len(cut)-1] // the cut rune may be incomplete
	}
	return cut + fmt.Sprintf("\n… cut at %d of %d bytes: narrow the request (a device, a path, a filter, a smaller limit).", len(cut), len(t))
}

func utf8Start(b byte) bool { return b&0xC0 != 0x80 }

// errText is an error with Canopy's hint, if it has one.
func errText(err error) string {
	e := apperr.As(err)
	t := e.Message
	if t == "" {
		t = err.Error()
	}
	if e.Hint != "" {
		t += "\nhint: " + e.Hint
	}
	return t
}
