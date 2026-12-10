package cli

import (
	"os/signal"
	"syscall"

	"github.com/spf13/cobra"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/mcpserver"
)

func newMCPCmd(g *globals) *cobra.Command {
	var op app.OperatorOptions
	var maxBytes int
	var auditFile string
	var noAudit bool
	cmd := &cobra.Command{
		Use:   "mcp",
		Short: "Serve read-only tools to AI assistants over MCP (stdio)",
		Long: `Serves Canopy's read-only tools to an MCP client (Claude Code, other AI
assistants) over stdin and stdout: the saved clusters, their Devices and
resources, the topology and path traces, gNMI capabilities and Get, the YANG
schema, and snapshots. Nothing changes a cluster or a device, and no tool
accepts or returns a password: credentials come from Canopy's own stores.

The MCP client starts it, for example in Claude Code:
  claude mcp add --scope user canopy -- canopy mcp`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if noAudit {
				auditFile = ""
			}
			s := mcpserver.New(g.service(), mcpserver.Options{Defaults: op, MaxBytes: maxBytes, AuditFile: auditFile})
			ctx, stop := signal.NotifyContext(ctx(cmd), syscall.SIGINT, syscall.SIGTERM)
			defer stop()
			return s.Run(ctx)
		},
	}
	cmd.Flags().StringVar(&op.Kubeconfig, "kubeconfig", "", "kubeconfig when a saved cluster doesn't name one (default $KUBECONFIG or ~/.kube/config)")
	cmd.Flags().StringVar(&op.Context, "kube-context", "", "kube context when a saved cluster doesn't name one (default: current)")
	cmd.Flags().StringVar(&op.Group, "api-group", "", "network-operator API group when a saved cluster doesn't name one (default: detected, wireapi.dev or networking.metal.ironcore.dev)")
	cmd.Flags().StringSliceVar(&op.Jumps, "operator-jump", nil, "SSH jump host(s) to reach devices managed by the operator")
	cmd.Flags().StringSliceVar(&op.IdentityFiles, "operator-identity", nil, "SSH key file(s) for --operator-jump")
	cmd.Flags().StringVar(&op.OperatorRepo, "operator-repo", "", "network-operator checkout for the verify tool's fixtures (default $CANOPY_OPERATOR_REPO or ../network-operator)")
	cmd.Flags().IntVar(&maxBytes, "max-bytes", mcpserver.DefaultMaxBytes, "cap each answer at this many bytes")
	cmd.Flags().StringVar(&auditFile, "audit-file", mcpserver.DefaultAuditFile(), "log every tool call (tool, arguments, duration, error) to this file")
	cmd.Flags().BoolVar(&noAudit, "no-audit", false, "don't log tool calls")
	return cmd
}
