package topology

import (
	"strings"
	"testing"

	"github.com/UniverseDevel/Canopy/internal/k8s"
)

const nxGroup = "nx.cisco." + k8s.DefaultGroup

func device(name, host string, ports ...string) k8s.Object {
	var ps []any
	for _, p := range ports {
		ps = append(ps, map[string]any{"name": p, "type": "10g", "supportedSpeedsGbps": []any{int64(1), int64(10)}})
	}
	return k8s.Object{Group: k8s.DefaultGroup, Kind: "Device", Namespace: "lab", Name: name,
		Labels: map[string]string{"site": "s1"},
		Spec:   map[string]any{"provider": "nx.cisco.networking.metal.ironcore.dev", "endpoint": map[string]any{"address": "192.0.2.1:9339"}},
		Status: map[string]any{"hostname": host, "ports": ps, "conditions": []any{cond("Ready", "True", "Ready")}}}
}

func cond(t, s, reason string) map[string]any {
	return map[string]any{"type": t, "status": s, "reason": reason}
}

// iface is a configured, operational physical Interface; peer is its
// interface-neighbor label, nbrs its LLDP neighbors as {system, port, validation}.
func iface(name, dev, port, peer string, nbrs ...[3]string) k8s.Object {
	o := k8s.Object{Group: k8s.DefaultGroup, Kind: "Interface", Namespace: "lab", Name: name, Labels: map[string]string{},
		Spec: map[string]any{"deviceRef": map[string]any{"name": dev}, "name": port, "type": "Physical", "adminState": "Up",
			"mtu": int64(9216), "ipv4": map[string]any{"addresses": []any{"10.0.0.0/31"}}},
		Status: map[string]any{"conditions": []any{cond("Ready", "True", "Ready"), cond("Configured", "True", "Configured"), cond("Operational", "True", "Operational")}}}
	if peer != "" {
		o.Labels[k8s.DefaultGroup+"/"+NeighborLabel] = peer
	}
	var ns []any
	for _, n := range nbrs {
		ns = append(ns, map[string]any{"systemName": n[0], "portId": n[1], "validation": n[2], "chassisId": "aa:bb"})
	}
	if ns != nil {
		o.Status["neighbors"] = ns
	}
	return o
}

func linkOf(t *testing.T, g *Graph, a, ap, b, bp string) *Link {
	t.Helper()
	for _, l := range g.Links {
		x, y := l.A, l.B
		if x.Node == a && PortKey(x.Port) == PortKey(ap) && y.Node == b && PortKey(y.Port) == PortKey(bp) ||
			y.Node == a && PortKey(y.Port) == PortKey(ap) && x.Node == b && PortKey(x.Port) == PortKey(bp) {
			return l
		}
	}
	t.Fatalf("no link %s %s -- %s %s; links: %+v", a, ap, b, bp, g.Links)
	return nil
}

func TestPortKey(t *testing.T) {
	for _, s := range []string{"Ethernet1/3", "eth1/3", "ethernet-1/3", " ETH1/3 "} {
		if PortKey(s) != "eth1/3" {
			t.Errorf("PortKey(%q) = %q", s, PortKey(s))
		}
	}
	if PortKey("lo0") != "lo0" {
		t.Error("lo0 changed")
	}
}

func TestVerifiedLinkFromBothEnds(t *testing.T) {
	// a spine-leaf link as in the devlab fabric: intended by labels on both
	// ends, seen by LLDP on both ends (Cisco announces Ethernet1/1, the device
	// reports eth1/1)
	objs := []k8s.Object{
		device("spine01", "spine01", "eth1/1", "eth1/2"),
		device("leaf01", "leaf01", "eth1/1", "eth1/2"),
		iface("spine01-eth1-1", "spine01", "eth1/1", "leaf01-eth1-1", [3]string{"leaf01", "Ethernet1/1", "Verified"}),
		iface("leaf01-eth1-1", "leaf01", "eth1/1", "spine01-eth1-1", [3]string{"spine01", "Ethernet1/1", "Verified"}),
	}
	g := Build(objs, nil)
	if len(g.Links) != 1 {
		t.Fatalf("want 1 link, got %d: %+v", len(g.Links), g.Links)
	}
	l := linkOf(t, g, "lab/spine01", "eth1/1", "lab/leaf01", "eth1/1")
	if l.State != LinkVerified || !l.Intended || !l.Observed {
		t.Errorf("state %s intended %v observed %v", l.State, l.Intended, l.Observed)
	}
	if l.A.Iface == "" || l.B.Iface == "" {
		t.Errorf("both ends should name their Interface: %+v", l)
	}
	if len(l.Sources) != 4 {
		t.Errorf("want 2 labels + 2 LLDP sources, got %v", l.Sources)
	}
	// the Interface lands on the reported port, with its config
	var p *Port
	for _, d := range g.Devices {
		if d.Name == "spine01" {
			p = d.Ports[0]
		}
	}
	if p == nil || p.Iface == nil || p.Iface.MTU != 9216 || len(p.Iface.IPv4) != 1 || p.Iface.Operational != "True" {
		t.Errorf("port config missing: %+v", p)
	}
}

func TestExternalPeerFromAnnotationAndLLDP(t *testing.T) {
	// the BGW's DCI port: the peer is an unmanaged router
	dci := iface("leaf02-eth1-3", "leaf02", "eth1/3", "", [3]string{"dci-rtr01", "ethernet-1/1", "Verified"})
	dci.Annotations = map[string]string{k8s.DefaultGroup + "/" + NeighborRawAnnotation: "dci-rtr01::ethernet-1/1"}
	g := Build([]k8s.Object{device("leaf02", "leaf02", "eth1/3"), dci}, nil)
	if len(g.Externals) != 1 || g.Externals[0].Name != "dci-rtr01" {
		t.Fatalf("externals: %+v", g.Externals)
	}
	l := linkOf(t, g, "lab/leaf02", "eth1/3", "ext:dci-rtr01", "ethernet-1/1")
	if l.State != LinkVerified {
		t.Errorf("state %s, sources %v", l.State, l.Sources)
	}
}

func TestLLDPNameWithADomainIsTheDevice(t *testing.T) {
	// LLDP announces the spine with its domain; the link is the intended one
	objs := []k8s.Object{
		device("spine01", "spine01", "eth1/1"),
		device("leaf01", "leaf01", "eth1/34"),
		iface("spine01-eth1-1", "spine01", "eth1/1", "leaf01-eth1-34", [3]string{"leaf01.net.example.com", "Ethernet1/34", "Verified"}),
		iface("leaf01-eth1-34", "leaf01", "eth1/34", "spine01-eth1-1", [3]string{"spine01.net.example.com", "Ethernet1/1", "Verified"}),
	}
	g := Build(objs, nil)
	if len(g.Externals) != 0 || len(g.Links) != 1 {
		t.Fatalf("externals %+v, links %+v", g.Externals, g.Links)
	}
	if l := linkOf(t, g, "lab/spine01", "eth1/1", "lab/leaf01", "eth1/34"); l.State != LinkVerified {
		t.Errorf("state %s: %v", l.State, l.Sources)
	}
	// an address is never cut at its dots
	g = Build([]k8s.Object{device("10", "10", "eth1/1"), iface("x", "10", "eth1/1", "", [3]string{"10.0.0.1", "eth1", ""})}, nil)
	if len(g.Externals) != 1 || g.Externals[0].Name != "10.0.0.1" {
		t.Fatalf("an IP neighbor matched a Device: %+v", g.Externals)
	}
}

func TestOperatorPortMismatchOnTheSamePortIsNaming(t *testing.T) {
	// the annotation says eth1/53, LLDP says Ethernet1/53: the operator
	// compares the names as written and reports PortMismatch
	up := iface("agg-eth1-8", "agg", "eth1/8", "", [3]string{"access01", "Ethernet1/53", "PortMismatch"})
	up.Annotations = map[string]string{k8s.DefaultGroup + "/" + NeighborRawAnnotation: "access01::eth1/53"}
	g := Build([]k8s.Object{device("agg", "agg", "eth1/8"), up}, nil)
	l := linkOf(t, g, "lab/agg", "eth1/8", "ext:access01", "eth1/53")
	if l.State != LinkNaming || !strings.Contains(l.Detail, "eth1/53 = Ethernet1/53") {
		t.Fatalf("state %s, detail %q", l.State, l.Detail)
	}
}

func TestLinkStates(t *testing.T) {
	notImpl := func(o k8s.Object) k8s.Object {
		o.Status = map[string]any{"conditions": []any{cond("Ready", "False", "NotImplemented")}}
		return o
	}
	objs := []k8s.Object{
		device("a", "a", "eth1/1", "eth1/2", "eth1/3", "eth1/4"),
		device("b", "b", "eth1/1", "eth1/2", "eth1/3", "eth1/4"),
		device("n1", "n1", "ethernet-1/1"),
		device("n2", "n2", "ethernet-1/1"),
		// intended, LLDP runs but sees nothing
		iface("a-1", "a", "eth1/1", "b-1"), iface("b-1", "b", "eth1/1", "a-1"),
		// intended a:2-b:2, but a:2 sees b:3 (cabled wrong)
		iface("a-2", "a", "eth1/2", "b-2", [3]string{"b", "Ethernet1/3", "PortMismatch"}),
		iface("b-2", "b", "eth1/2", "a-2"),
		// seen, not intended
		iface("a-4", "a", "eth1/4", "", [3]string{"stranger", "Gi0/1", ""}),
		// a provider that can't do Interfaces: nothing to judge (the devlab's Nokia)
		notImpl(iface("n1-1", "n1", "ethernet-1/1", "n2-1")), notImpl(iface("n2-1", "n2", "ethernet-1/1", "n1-1")),
		// Interfaces configured and up, but the provider reports no neighbors
		// anywhere and there is no LLDP object: still nothing to judge
		device("n3", "n3", "ethernet-1/1"), device("n4", "n4", "ethernet-1/1"),
		iface("n3-1", "n3", "ethernet-1/1", "n4-1"), iface("n4-1", "n4", "ethernet-1/1", "n3-1"),
		// the same with a ready LLDP object on one end: LLDP runs, so silence means missing
		device("c1", "c1", "eth1/1"), device("c2", "c2", "eth1/1"),
		iface("c1-1", "c1", "eth1/1", "c2-1"), iface("c2-1", "c2", "eth1/1", "c1-1"),
		{Group: k8s.DefaultGroup, Kind: "LLDP", Namespace: "lab", Name: "c1-lldp", Spec: map[string]any{"deviceRef": map[string]any{"name": "c1"}},
			Status: map[string]any{"conditions": []any{cond("Ready", "True", "Ready")}}},
	}
	g := Build(objs, nil)
	cases := []struct{ a, ap, b, bp, want string }{
		{"lab/a", "eth1/1", "lab/b", "eth1/1", LinkMissing},
		{"lab/a", "eth1/2", "lab/b", "eth1/2", LinkMismatch},
		{"lab/a", "eth1/2", "lab/b", "eth1/3", LinkUnexpected},
		{"lab/a", "eth1/4", "ext:stranger", "Gi0/1", LinkUnexpected},
		{"lab/n1", "ethernet-1/1", "lab/n2", "ethernet-1/1", LinkUnknown},
		{"lab/n3", "ethernet-1/1", "lab/n4", "ethernet-1/1", LinkUnknown},
		{"lab/c1", "eth1/1", "lab/c2", "eth1/1", LinkMissing},
	}
	for _, c := range cases {
		if l := linkOf(t, g, c.a, c.ap, c.b, c.bp); l.State != c.want {
			t.Errorf("%s %s -- %s %s: state %s, want %s (%s)", c.a, c.ap, c.b, c.bp, l.State, c.want, l.Detail)
		}
	}
}

func TestPlacementAndReferences(t *testing.T) {
	lldp := k8s.Object{Group: k8s.DefaultGroup, Kind: "LLDP", Namespace: "lab", Name: "a-lldp",
		Spec: map[string]any{"deviceRef": map[string]any{"name": "a"}, "interfaceRefs": []any{map[string]any{"name": "a-1"}}}}
	peer := k8s.Object{Group: k8s.DefaultGroup, Kind: "BGPPeer", Namespace: "lab", Name: "a-peer",
		Spec: map[string]any{"deviceRef": map[string]any{"name": "a"},
			"providerConfigRef": map[string]any{"apiVersion": nxGroup + "/v1alpha1", "kind": "BGPPeerConfig", "name": "peer-cfg"},
			"localAddress":      map[string]any{"interfaceRef": map[string]any{"name": "a-1"}}}}
	cfg := k8s.Object{Group: nxGroup, Kind: "BGPPeerConfig", Namespace: "lab", Name: "peer-cfg", Spec: map[string]any{}}
	pool := k8s.Object{Group: "pool." + k8s.DefaultGroup, Kind: "IPAddressPool", Namespace: "lab", Name: "p", Spec: map[string]any{}}
	lo := iface("a-lo0", "a", "lo0", "")
	lo.Spec["type"] = "Loopback"
	g := Build([]k8s.Object{device("a", "a", "eth1/1"), iface("a-1", "a", "eth1/1", ""), lo, lldp, peer, cfg, pool}, []k8s.GroupKind{
		{Group: k8s.DefaultGroup, Kind: "LLDP"}, {Group: nxGroup, Kind: "BGPPeerConfig"}, {Group: k8s.DefaultGroup, Kind: "OSPF"}})
	byID := map[string]*Resource{}
	for _, r := range g.Resources {
		byID[r.ID] = r
	}
	if r := byID["BGPPeerConfig/lab/peer-cfg"]; r == nil || r.Device != "lab/a" || r.Via != "BGPPeer/lab/a-peer" || r.Category != CatProvider {
		t.Errorf("provider config should attach through the BGPPeer: %+v", r)
	}
	if r := byID["IPAddressPool/lab/p"]; r == nil || r.Device != "" || r.Category != CatIPAM {
		t.Errorf("a pool belongs to no device: %+v", r)
	}
	ifc := byID["Interface/lab/a-1"]
	if len(ifc.RefBy) != 2 {
		t.Errorf("a-1 should be referenced by the LLDP and the BGPPeer: %v", ifc.RefBy)
	}
	var d *Device
	for _, x := range g.Devices {
		d = x
	}
	if len(d.Resources) != 5 { // a-1, a-lo0, LLDP, BGPPeer, its config
		t.Errorf("device resources: %v", d.Resources)
	}
	if len(d.Logical) != 1 || d.Logical[0].Name != "lo0" || d.Logical[0].Iface == nil {
		t.Errorf("lo0 should be a logical interface: %+v", d.Logical)
	}
	if len(d.Ports[0].Iface.ReferencedBy) != 2 {
		t.Errorf("the port should list what refers to its Interface: %+v", d.Ports[0].Iface)
	}
	// served kinds are listed even without objects
	found := false
	for _, k := range g.Kinds {
		if k.Kind == "OSPF" && k.Count == 0 && k.Category == CatRouting {
			found = true
		}
	}
	if !found {
		t.Errorf("kinds: %+v", g.Kinds)
	}
}

func TestRefsSkipDeviceAndSecrets(t *testing.T) {
	rs := refs(map[string]any{
		"deviceRef": map[string]any{"name": "d"},
		"secretRef": map[string]any{"name": "s"},
		"vrfRef":    map[string]any{"name": "blue"},
		"nested":    []any{map[string]any{"memberInterfaceRefs": []any{map[string]any{"name": "e1"}, map[string]any{"name": "e2"}}}},
	})
	if len(rs) != 3 {
		t.Fatalf("refs: %+v", rs)
	}
	if rs[0].Kind != "Interface" || rs[0].Field != "spec.nested[0].memberInterfaceRefs[0]" || rs[2].Kind != "VRF" {
		t.Errorf("refs: %+v", rs)
	}
}

// TestEveryKindHasACategory: every kind network-operator serves (core and
// sub-groups, as listed by kubectl api-resources on the devlab cluster) is
// placed deliberately. A new kind fails here until it's classified in kinds.go.
func TestEveryKindHasACategory(t *testing.T) {
	served := map[string][]string{
		k8s.DefaultGroup: {"AAA", "AccessControlList", "BGP", "BGPPeer", "Banner", "Certificate", "CommunitySet", "ConfigBackup",
			"ConsoleConnection", "DHCPRelay", "DNS", "EVPNInstance", "EthernetSegment", "ISIS", "Interface", "LLDP", "MacSec",
			"ManagementAccess", "NTP", "NetworkVirtualizationEdge", "OSPF", "PIM", "PrefixSet", "Probe", "RoutingPolicy", "SNMP",
			"StaticRoute", "Syslog", "User", "VLAN", "VRF"},
		"evpn." + k8s.DefaultGroup:    {"Fabric"},
		"overlay." + k8s.DefaultGroup: {"Network", "NetworkAttachment"},
		"pool." + k8s.DefaultGroup:    {"Claim", "IPAddress", "IPAddressPool", "IPPrefix", "IPPrefixPool", "Index", "IndexPool"},
		nxGroup: {"AAAConfig", "BGPConfig", "BGPPeerConfig", "BorderGateway", "EVPNInstanceConfig", "EthernetSegmentConfig",
			"InterfaceConfig", "LLDPConfig", "ManagementAccessConfig", "NetworkVirtualizationEdgeConfig", "PIMConfig", "System", "VPCDomain"},
	}
	for g, ks := range served {
		for _, k := range ks {
			if c := Category(g, k); c == CatOther {
				t.Errorf("%s %s has no category", g, k)
			}
		}
	}
}

func TestSilentNeighborIsUnknown(t *testing.T) {
	host := iface("leaf01-eth1-10", "leaf01", "eth1/10", "")
	host.Annotations = map[string]string{k8s.DefaultGroup + "/" + NeighborRawAnnotation: "host01::eth1"}
	dci := iface("leaf01-eth1-3", "leaf01", "eth1/3", "")
	dci.Annotations = map[string]string{k8s.DefaultGroup + "/" + NeighborRawAnnotation: "dci01::e1-1"}
	dci2 := iface("leaf02-eth1-3", "leaf02", "eth1/3", "", [3]string{"dci01", "e1-2", "Verified"})
	dci2.Annotations = map[string]string{k8s.DefaultGroup + "/" + NeighborRawAnnotation: "dci01::e1-2"}
	g := Build([]k8s.Object{
		device("leaf01", "leaf01", "eth1/3", "eth1/10"), device("leaf02", "leaf02", "eth1/3"),
		// leaf01 runs LLDP: its other port sees a neighbor
		iface("leaf01-eth1-1", "leaf01", "eth1/1", "", [3]string{"x", "y", ""}),
		host, dci, dci2,
	}, nil)
	// the host never shows up in LLDP: unknown
	if l := linkOf(t, g, "lab/leaf01", "eth1/10", "ext:host01", "eth1"); l.State != LinkUnknown || !strings.Contains(l.Detail, "no LLDP agent") {
		t.Errorf("host link = %s %q", l.State, l.Detail)
	}
	// the DCI router speaks LLDP (seen on leaf02): its silence on leaf01 counts
	if l := linkOf(t, g, "lab/leaf01", "eth1/3", "ext:dci01", "e1-1"); l.State != LinkMissing {
		t.Errorf("dci link = %s %q", l.State, l.Detail)
	}
}

func TestOwner(t *testing.T) {
	// an EVPNInterconnect makes an OSPF with a generated name, owned by it
	// (the controller) and by the Device; an orphan points at a missing owner
	ic := k8s.Object{Group: "nx.overlay." + k8s.DefaultGroup, Kind: "EVPNInterconnect", Namespace: "lab", Name: "dci-az1"}
	ospf := k8s.Object{Group: k8s.DefaultGroup, Kind: "OSPF", Namespace: "lab", Name: "underlay-6a60",
		Spec:   map[string]any{"deviceRef": map[string]any{"name": "leaf01"}},
		Owners: []k8s.Owner{{Kind: "Device", Name: "leaf01"}, {Kind: "EVPNInterconnect", Name: "dci-az1", Controller: true}}}
	orphan := k8s.Object{Group: k8s.DefaultGroup, Kind: "OSPF", Namespace: "lab", Name: "underlay-9f00",
		Owners: []k8s.Owner{{Kind: "EVPNInterconnect", Name: "gone"}}}
	plain := k8s.Object{Group: k8s.DefaultGroup, Kind: "OSPF", Namespace: "lab", Name: "mine",
		Owners: []k8s.Owner{{Kind: "Device", Name: "leaf01"}}}
	g := Build([]k8s.Object{device("leaf01", "leaf01"), ic, ospf, orphan, plain}, nil)
	by := map[string]*Resource{}
	for _, r := range g.Resources {
		by[r.Name] = r
	}
	if o := by["underlay-6a60"].Owner; o == nil || o.Kind != "EVPNInterconnect" || o.Name != "dci-az1" || !o.Resolved || o.Target != "EVPNInterconnect/lab/dci-az1" {
		t.Errorf("owner: %+v", o)
	}
	if by["underlay-6a60"].Device != "lab/leaf01" {
		t.Errorf("device: %q", by["underlay-6a60"].Device)
	}
	if o := by["underlay-9f00"].Owner; o == nil || o.Name != "gone" || o.Resolved {
		t.Errorf("missing owner: %+v", o)
	}
	if o := by["mine"].Owner; o != nil {
		t.Errorf("a Device owner is no owner here: %+v", o)
	}
}
