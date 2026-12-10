package mcpserver

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/k8s"
	"github.com/UniverseDevel/Canopy/internal/topology"
	"github.com/UniverseDevel/Canopy/internal/web"
)

// ClusterIn picks a saved cluster and a namespace.
type ClusterIn struct {
	Cluster   string `json:"cluster,omitempty" jsonschema:"a saved cluster's name (see clusters); empty: the active one"`
	Namespace string `json:"namespace,omitempty" jsonschema:"a namespace; empty: all namespaces"`
}

func (s *Server) clusterOpts(in ClusterIn) app.OperatorOptions {
	return web.ClusterOptions(in.Cluster, s.opts.Defaults)
}

func (s *Server) cluster(in ClusterIn) (app.OperatorOptions, *k8s.Client, error) {
	o := s.clusterOpts(in)
	cl, err := s.svc.Operator(o)
	return o, cl, err
}

// graph builds the topology from the cluster's objects (the watch cache).
func (s *Server) graph(ctx context.Context, in ClusterIn) (*topology.Graph, string, error) {
	_, cl, err := s.cluster(in)
	if err != nil {
		return nil, "", err
	}
	wt, err := cl.WatchObjects(ctx, in.Namespace)
	if err != nil {
		return nil, "", err
	}
	objs, kinds, skipped := wt.Objects()
	g := topology.Build(objs, kinds)
	g.Skipped = skipped
	return g, cl.Context, nil
}

func (s *Server) clusterTools() {
	add(s, "clusters", "Clusters", "The saved network-operator clusters (Canopy's NetOp workspace): name, kube context, whether it is active or marked read-only.",
		func(context.Context, struct{}) (any, error) {
			cs := web.Clusters()
			if len(cs) == 0 {
				return "no saved clusters: the default kubeconfig and context are used (canopy mcp --kubeconfig/--context)", nil
			}
			return cs, nil
		})

	type devicesIn struct {
		ClusterIn
		Labels string `json:"labels,omitempty" jsonschema:"label selector: key=value pairs or bare keys, comma separated (all must match)"`
	}
	add(s, "devices", "Devices", "The cluster's Device objects: name, provider, address, Ready, phase, model and firmware, and labels.",
		func(ctx context.Context, in devicesIn) (any, error) {
			_, cl, err := s.cluster(in.ClusterIn)
			if err != nil {
				return nil, err
			}
			ds, err := cl.Devices(ctx, in.Namespace)
			if err != nil {
				return nil, err
			}
			type row struct {
				Device   string            `json:"device"`
				Provider string            `json:"provider"`
				Address  string            `json:"address"`
				Ready    string            `json:"ready"`
				Phase    string            `json:"phase,omitempty"`
				Paused   bool              `json:"paused,omitempty"`
				Model    string            `json:"model,omitempty"`
				Firmware string            `json:"firmware,omitempty"`
				Labels   map[string]string `json:"labels,omitempty"`
			}
			out := []row{}
			for _, d := range ds {
				if !matchLabels(d.Labels, in.Labels) {
					continue
				}
				out = append(out, row{Device: d.Namespace + "/" + d.Name, Provider: d.Provider, Address: d.Address, Ready: d.Ready,
					Phase: d.Phase, Paused: d.Paused, Model: d.Model, Firmware: d.Firmware, Labels: d.Labels})
			}
			return out, nil
		})

	type resourcesIn struct {
		ClusterIn
		Device string `json:"device" jsonschema:"the Device's name (namespace/name or name)"`
	}
	add(s, "resources", "Device resources", "The objects that configure one Device (spec.deviceRef): kind, name, Ready, paused, generation.",
		func(ctx context.Context, in resourcesIn) (any, error) {
			ns, name := splitName(in.Device, in.Namespace)
			_, cl, err := s.cluster(in.ClusterIn)
			if err != nil {
				return nil, err
			}
			rs, err := cl.Resources(ctx, ns, name)
			if err != nil {
				return nil, err
			}
			var b strings.Builder
			for _, r := range rs {
				fmt.Fprintf(&b, "%s/%s ready=%s", r.Kind, r.Name, r.Ready)
				if r.Paused {
					b.WriteString(" PAUSED")
				}
				if r.Observed != 0 && r.Observed != r.Generation {
					fmt.Fprintf(&b, " (generation %d, observed %d)", r.Generation, r.Observed)
				}
				for _, c := range r.Conditions {
					if c.Status == "False" && c.Type != "Paused" && c.Message != "" {
						fmt.Fprintf(&b, " — %s: %s", c.Type, short(c.Message, 300))
						break
					}
				}
				b.WriteByte('\n')
			}
			if b.Len() == 0 {
				return "no resources reference " + ns + "/" + name, nil
			}
			return b.String(), nil
		})

	type resourceIn struct {
		ClusterIn
		Kind string `json:"kind" jsonschema:"the object's kind, e.g. ISIS, Interface, BGPPeer"`
		Name string `json:"name" jsonschema:"the object's name"`
	}
	add(s, "resource", "Resource", "One operator object as YAML: spec, status and conditions, the objects it refers to and is referred by, its owner and Device. Secrets are never read.",
		func(ctx context.Context, in resourceIn) (any, error) {
			g, _, err := s.graph(ctx, in.ClusterIn)
			if err != nil {
				return nil, err
			}
			var hits []*topology.Resource
			for _, r := range g.Resources {
				if strings.EqualFold(r.Kind, in.Kind) && r.Name == in.Name {
					hits = append(hits, r)
				}
			}
			switch len(hits) {
			case 0:
				return nil, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "no %s named %s", in.Kind, in.Name)
			case 1:
			default:
				return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%d objects %s/%s in different namespaces: give the namespace", len(hits), in.Kind, in.Name)
			}
			r := hits[0]
			doc := map[string]any{"kind": r.Kind, "namespace": r.Namespace, "name": r.Name, "ready": r.Ready}
			put := func(k string, v any, ok bool) {
				if ok {
					doc[k] = v
				}
			}
			put("device", r.Device, r.Device != "")
			put("reason", r.Reason, r.Reason != "")
			put("message", r.Message, r.Message != "")
			put("paused", true, r.Paused)
			put("owner", r.Owner, r.Owner != nil)
			put("refs", r.Refs, len(r.Refs) > 0)
			put("referencedBy", r.RefBy, len(r.RefBy) > 0)
			put("spec", r.Spec, len(r.Spec) > 0)
			put("status", r.Status, len(r.Status) > 0)
			b, err := yaml.Marshal(doc)
			if err != nil {
				return nil, err
			}
			return string(b), nil
		})

	add(s, "topology_summary", "Topology summary", "The cluster's topology in short: counts of devices, links, routing sessions (BGP, OSPF, IS-IS), overlay segments and resources by state, and every problem: links not verified, sessions not up, resources not ready.",
		func(ctx context.Context, in ClusterIn) (any, error) {
			g, kube, err := s.graph(ctx, in)
			if err != nil {
				return nil, err
			}
			return summary(g, kube), nil
		})

	type queryIn struct {
		ClusterIn
		What   string `json:"what" jsonschema:"devices, links, sessions, segments, externals or resources"`
		State  string `json:"state,omitempty" jsonschema:"only rows in this state (e.g. verified, mismatch, up, down, inferred, unknown; for devices and resources: True, False, Unknown)"`
		Proto  string `json:"proto,omitempty" jsonschema:"sessions only: bgp, ospf or isis"`
		Device string `json:"device,omitempty" jsonschema:"only rows that involve a device whose name contains this"`
		Kind   string `json:"kind,omitempty" jsonschema:"resources only: this kind"`
	}
	add(s, "topology_query", "Topology query", "Rows of one part of the topology, filtered: devices, links (cabling and LLDP), sessions (BGP, OSPF, IS-IS adjacencies), segments (VNIs with members and tunnels), externals (unmanaged neighbors) or resources.",
		func(ctx context.Context, in queryIn) (any, error) {
			g, _, err := s.graph(ctx, in.ClusterIn)
			if err != nil {
				return nil, err
			}
			return query(g, in.What, in.State, in.Proto, in.Device, in.Kind)
		})

	type traceIn struct {
		ClusterIn
		VNI        int64  `json:"vni" jsonschema:"the overlay segment's VNI"`
		FromDevice string `json:"fromDevice" jsonschema:"the Device where the frame enters (name)"`
		FromPort   string `json:"fromPort" jsonschema:"the port it enters on, e.g. eth1/10"`
		ToDevice   string `json:"toDevice" jsonschema:"the Device where it leaves"`
		ToPort     string `json:"toPort" jsonschema:"the port it leaves on"`
		Headers    bool   `json:"headers,omitempty" jsonschema:"also list the header stack on each hop"`
	}
	add(s, "trace", "Trace a frame", "Traces a frame on an overlay segment between two ports, from the cluster's objects only: every hop, where it is wrapped in VXLAN and unwrapped, the equal-cost underlay paths, how broadcasts travel; or why it can't get there.",
		func(ctx context.Context, in traceIn) (any, error) {
			g, _, err := s.graph(ctx, in.ClusterIn)
			if err != nil {
				return nil, err
			}
			from, err := deviceID(g, in.FromDevice)
			if err != nil {
				return nil, err
			}
			to, err := deviceID(g, in.ToDevice)
			if err != nil {
				return nil, err
			}
			t := g.TraceFrame(in.VNI, topology.TraceEnd{Node: from, Port: in.FromPort}, topology.TraceEnd{Node: to, Port: in.ToPort})
			return traceText(t, in.Headers), nil
		})

	type verifyIn struct {
		ClusterIn
		Kind string `json:"kind" jsonschema:"the resource's kind"`
		Name string `json:"name" jsonschema:"the resource's name"`
	}
	add(s, "verify", "Verify a resource on its device", "Checks one resource against its device (read-only gNMI Get): the leaves the provider's test fixture for that kind writes, filled with the resource's values, must be on the device. Needs a network-operator checkout for the fixtures.",
		func(ctx context.Context, in verifyIn) (any, error) {
			o, cl, err := s.cluster(in.ClusterIn)
			if err != nil {
				return nil, err
			}
			ns := firstNonEmpty(in.Namespace, "default")
			r, err := cl.GetResource(ctx, in.Kind, ns, in.Name)
			if err != nil {
				return nil, err
			}
			dev, _ := r.Spec["deviceRef"].(map[string]any)
			devName, _ := dev["name"].(string)
			if devName == "" {
				return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%s/%s has no spec.deviceRef", in.Kind, in.Name)
			}
			id, err := s.deviceSession(ctx, in.ClusterIn, ns, devName)
			if err != nil {
				return nil, err
			}
			v, err := s.svc.Verify(ctx, o, id, in.Kind, ns, in.Name, false, "", "")
			if err != nil {
				return nil, err
			}
			return verifyText(v), nil
		})
}

func matchLabels(have map[string]string, sel string) bool {
	for _, p := range strings.Split(sel, ",") {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		k, v, eq := strings.Cut(p, "=")
		got, ok := have[strings.TrimSpace(k)]
		if !ok || eq && got != strings.TrimSpace(v) {
			return false
		}
	}
	return true
}

func splitName(s, ns string) (string, string) {
	if a, b, ok := strings.Cut(s, "/"); ok {
		return a, b
	}
	return firstNonEmpty(ns, "default"), s
}

// deviceID finds a Device by name or namespace/name.
func deviceID(g *topology.Graph, name string) (string, error) {
	var hits []string
	for _, d := range g.Devices {
		if d.ID == name || d.Name == name {
			hits = append(hits, d.ID)
		}
	}
	switch len(hits) {
	case 1:
		return hits[0], nil
	case 0:
		return "", apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "no Device named %s", name)
	}
	return "", apperr.New(apperr.ClassUsage, apperr.CodeUsage, "several Devices named %s: give namespace/name", name)
}

func summary(g *topology.Graph, context string) string {
	var b strings.Builder
	count := func(title string, m map[string]int) {
		keys := make([]string, 0, len(m))
		for k := range m {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			parts = append(parts, fmt.Sprintf("%s %d", k, m[k]))
		}
		fmt.Fprintf(&b, "%s: %s\n", title, strings.Join(parts, ", "))
	}
	fmt.Fprintf(&b, "context %s\n", context)
	devs := map[string]int{}
	for _, d := range g.Devices {
		devs["ready="+d.Ready]++
	}
	count(fmt.Sprintf("devices (%d)", len(g.Devices)), devs)
	links := map[string]int{}
	for _, l := range g.Links {
		links[l.State]++
	}
	count(fmt.Sprintf("links (%d)", len(g.Links)), links)
	sess := map[string]int{}
	for _, x := range g.Sessions {
		sess[x.Proto+" "+x.State]++
	}
	count(fmt.Sprintf("sessions (%d)", len(g.Sessions)), sess)
	for _, sg := range g.Segments {
		fmt.Fprintf(&b, "segment VNI %d (%s): %d members, domains %s, %d tunnels", sg.VNI, sg.Type, len(sg.Members), strings.Join(sg.Domains, ", "), len(sg.Tunnels))
		if sg.Detail != "" {
			b.WriteString(" — " + sg.Detail)
		}
		b.WriteByte('\n')
	}
	res := map[string]int{}
	for _, r := range g.Resources {
		res["ready="+r.Ready]++
	}
	count(fmt.Sprintf("resources (%d)", len(g.Resources)), res)
	if len(g.Skipped) > 0 {
		fmt.Fprintf(&b, "kinds not readable (RBAC): %s\n", strings.Join(g.Skipped, ", "))
	}

	b.WriteString("\nproblems:\n")
	n := 0
	for _, l := range g.Links {
		if l.State != topology.LinkVerified && l.State != topology.LinkNaming {
			n++
			fmt.Fprintf(&b, "- link %s: %s%s\n", linkName(l), l.State, dash(l.Detail))
		}
	}
	for _, x := range g.Sessions {
		if x.State != topology.SessionUp && x.State != topology.SessionInferred {
			n++
			fmt.Fprintf(&b, "- %s: %s%s\n", sessName(x), x.State, dash(short(x.Detail, 300)))
		}
	}
	for _, r := range g.Resources {
		// objects without a Ready condition (pools, claims) aren't problems
		if r.Ready == "False" {
			n++
			fmt.Fprintf(&b, "- %s/%s not ready%s\n", r.Kind, r.Name, dash(short(firstNonEmpty(r.Message, r.Reason), 300)))
		}
	}
	for _, d := range g.Devices {
		if d.Ready != "True" {
			n++
			fmt.Fprintf(&b, "- Device %s ready=%s (%s)\n", d.Name, d.Ready, d.Phase)
		}
	}
	if n == 0 {
		b.WriteString("none\n")
	}
	return b.String()
}

func query(g *topology.Graph, what, state, proto, device, kind string) (any, error) {
	has := func(ids ...string) bool {
		if device == "" {
			return true
		}
		for _, id := range ids {
			if strings.Contains(id, device) {
				return true
			}
		}
		return false
	}
	st := func(s string) bool { return state == "" || strings.EqualFold(s, state) }
	var b strings.Builder
	switch what {
	case "devices":
		for _, d := range g.Devices {
			if !has(d.ID) || !st(d.Ready) {
				continue
			}
			fmt.Fprintf(&b, "%s ready=%s %s %s %s %s ports %s", d.ID, d.Ready, d.Provider, d.Model, d.Firmware, d.Address, d.PortSummary)
			if d.Overlay != nil {
				if d.Overlay.VTEP != "" {
					fmt.Fprintf(&b, " VTEP %s", d.Overlay.VTEP)
				}
				if d.Overlay.BGW != nil {
					b.WriteString(" border-gateway")
				}
				if d.Overlay.Domain != "" {
					fmt.Fprintf(&b, " EVPN domain of %s", d.Overlay.Domain)
				}
			}
			b.WriteByte('\n')
		}
	case "links":
		for _, l := range g.Links {
			if !has(l.A.Node, l.B.Node) || !st(l.State) {
				continue
			}
			fmt.Fprintf(&b, "%s: %s%s\n", linkName(l), l.State, dash(l.Detail))
		}
	case "sessions":
		for _, x := range g.Sessions {
			if !has(x.A.Node, x.B.Node) || !st(x.State) || proto != "" && !strings.EqualFold(x.Proto, proto) {
				continue
			}
			fmt.Fprintf(&b, "%s: %s", sessName(x), x.State)
			if len(x.Info) > 0 {
				fmt.Fprintf(&b, " [%s]", strings.Join(x.Info, ", "))
			}
			b.WriteString(dash(short(x.Detail, 400)) + "\n")
		}
	case "segments":
		for _, sg := range g.Segments {
			fmt.Fprintf(&b, "VNI %d %s group=%s vrf=%s domains=%s%s\n", sg.VNI, sg.Type, firstNonEmpty(sg.Group, "-"), firstNonEmpty(sg.VRF, "-"), strings.Join(sg.Domains, ","), dash(sg.Detail))
			for _, m := range sg.Members {
				if !has(m.Device) {
					continue
				}
				fmt.Fprintf(&b, "  member %s VLAN %d VTEP %s domain %s ready=%s ports %s", nodeName(m.Device), m.VLAN, firstNonEmpty(m.VTEP, "-"), firstNonEmpty(m.Domain, "-"), m.Ready, strings.Join(m.Ports, ","))
				if m.BGW {
					b.WriteString(" border-gateway")
				}
				b.WriteString(dash(firstNonEmpty(m.Detail, m.Reason)) + "\n")
			}
			for _, t := range sg.Tunnels {
				if has(t.A, t.B) {
					fmt.Fprintf(&b, "  tunnel %s — %s %s ready=%v\n", nodeName(t.A), nodeName(t.B), t.Kind, t.Ready)
				}
			}
		}
	case "externals":
		for _, e := range g.Externals {
			if has(e.ID) {
				fmt.Fprintf(&b, "%s chassis=%s ports %s\n", e.Name, firstNonEmpty(e.ChassisID, "-"), strings.Join(e.Ports, ","))
			}
		}
	case "resources":
		for _, r := range g.Resources {
			if !has(r.Device) || !st(r.Ready) || kind != "" && !strings.EqualFold(r.Kind, kind) {
				continue
			}
			fmt.Fprintf(&b, "%s/%s/%s ready=%s device=%s%s\n", r.Kind, r.Namespace, r.Name, r.Ready, firstNonEmpty(nodeName(r.Device), "-"), dash(short(firstNonEmpty(r.Message, r.Reason), 200)))
		}
	default:
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "what: devices, links, sessions, segments, externals or resources")
	}
	if b.Len() == 0 {
		return "no rows match", nil
	}
	return b.String(), nil
}

func traceText(t *topology.Trace, headers bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "VNI %d", t.VNI)
	if t.VLAN != 0 {
		fmt.Fprintf(&b, " (VLAN %d)", t.VLAN)
	}
	fmt.Fprintf(&b, ": %s\n", t.Kind)
	if t.Blocked != "" {
		b.WriteString("blocked: " + t.Blocked + "\n")
		return b.String()
	}
	for i, p := range t.Paths {
		fmt.Fprintf(&b, "\npath %d:\n", i+1)
		for _, h := range p {
			fmt.Fprintf(&b, "- %s", nodeName(h.Node))
			if h.In != "" || h.Out != "" {
				fmt.Fprintf(&b, " [%s → %s]", firstNonEmpty(h.In, "·"), firstNonEmpty(h.Out, "·"))
			}
			if h.Wrap != "" {
				fmt.Fprintf(&b, " %s", h.Wrap)
			}
			fmt.Fprintf(&b, " (%s): %s\n", h.Role, h.Action)
			if headers {
				for _, x := range h.Headers {
					outer := ""
					if x.Outer {
						outer = "outer "
					}
					fmt.Fprintf(&b, "    %s%s: %s\n", outer, x.Layer, x.Text)
				}
			}
		}
	}
	if t.BUM != nil {
		b.WriteString("\nbroadcasts: " + t.BUM.Text + "\n")
	}
	for _, n := range t.Notes {
		b.WriteString("note: " + n + "\n")
	}
	return b.String()
}

func verifyText(v *app.Verification) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s %s/%s on %s: %s (fixture %s)\n", v.Mode, v.Resource.Kind, v.Resource.Name, v.Device, v.Verdict, firstNonEmpty(v.Fixture, "-"))
	for _, r := range v.Reasons {
		b.WriteString("- " + r + "\n")
	}
	for _, l := range v.Leaves {
		fmt.Fprintf(&b, "%s %s expected=%v actual=%v\n", l.Status, l.Path, l.Expected, l.Actual)
	}
	return b.String()
}

func linkName(l *topology.Link) string {
	return fmt.Sprintf("%s %s — %s %s", nodeName(l.A.Node), l.A.Port, nodeName(l.B.Node), l.B.Port)
}

func sessName(x *topology.Session) string {
	end := func(e topology.SessionEnd) string {
		if e.Port != "" {
			return nodeName(e.Node) + " " + e.Port
		}
		return nodeName(e.Node) + " " + e.Address
	}
	return fmt.Sprintf("%s %s — %s", strings.ToUpper(x.Proto), end(x.A), end(x.B))
}

// nodeName drops the namespace of a Device ID and the ext: of an external.
func nodeName(id string) string {
	if n, ok := strings.CutPrefix(id, "ext:"); ok {
		return n
	}
	if _, n, ok := strings.Cut(id, "/"); ok {
		return n
	}
	return id
}

func dash(s string) string {
	if s == "" {
		return ""
	}
	return " — " + s
}

func short(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

func firstNonEmpty(s ...string) string {
	for _, x := range s {
		if x != "" {
			return x
		}
	}
	return ""
}
