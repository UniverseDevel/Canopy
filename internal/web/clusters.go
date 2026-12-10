package web

import "github.com/UniverseDevel/Canopy/internal/app"

// The saved clusters (the NetOp workspace's profiles) for other front ends,
// such as the MCP server, so a cluster name means the same everywhere.

// ClusterInfo is one saved cluster.
type ClusterInfo struct {
	Name       string `json:"name"`
	Context    string `json:"context,omitempty"`
	Kubeconfig string `json:"kubeconfig,omitempty"`
	ReadOnly   bool   `json:"readOnly,omitempty"`
	Group      string `json:"group,omitempty"` // configured API group; empty: detected
	Active     bool   `json:"active,omitempty"`
}

// Clusters lists the saved clusters; Active marks the one the UI uses.
func Clusters() []ClusterInfo {
	c := readOpConfig()
	out := make([]ClusterInfo, 0, len(c.Profiles))
	for _, p := range c.Profiles {
		out = append(out, ClusterInfo{Name: p.Name, Context: p.Context, Kubeconfig: p.Kubeconfig, ReadOnly: p.ReadOnly, Group: p.Group, Active: p.Name == c.Active})
	}
	return out
}

// ClusterOptions resolves a saved cluster ("" for the active one) the way
// the UI does: its saved settings, then the given defaults.
func ClusterOptions(name string, defaults app.OperatorOptions) app.OperatorOptions {
	s := &Server{OpDefaults: defaults}
	return s.opts(app.OperatorOptions{Profile: name})
}
