package topology

import (
	"strings"
	"testing"

	"github.com/UniverseDevel/Canopy/internal/k8s"
)

func obj(kind, name, dev string, spec, status map[string]any) k8s.Object {
	if spec == nil {
		spec = map[string]any{}
	}
	spec["deviceRef"] = map[string]any{"name": dev}
	if status == nil {
		status = map[string]any{}
	}
	if _, ok := status["conditions"]; !ok {
		status["conditions"] = []any{cond("Ready", "True", "Ready")}
	}
	return k8s.Object{Group: k8s.DefaultGroup, Kind: kind, Namespace: "lab", Name: name, Spec: spec, Status: status}
}

func addr(o k8s.Object, a string) k8s.Object {
	o.Spec["ipv4"] = map[string]any{"addresses": []any{a}}
	return o
}

func loopback(name, dev, port, a string) k8s.Object {
	o := obj("Interface", name, dev, map[string]any{"name": port, "type": "Loopback", "adminState": "Up"}, nil)
	return addr(o, a)
}

func ref(name string) map[string]any { return map[string]any{"name": name} }

// fabric is a spine and two leaves: lo0 for BGP, lo1 as VTEP, /31 links in
// OSPF, iBGP EVPN with the spine as route reflector, VLAN 10 / VNI 100010 on
// both leaves, a host port on leaf01 only.
func fabric() []k8s.Object {
	objs := []k8s.Object{
		device("spine01", "spine01", "eth1/1", "eth1/2"),
		device("leaf01", "leaf01", "eth1/1", "eth1/10"),
		device("leaf02", "leaf02", "eth1/1"),
		addr(iface("spine01-eth1-1", "spine01", "eth1/1", "leaf01-eth1-1", [3]string{"leaf01", "Ethernet1/1", "Verified"}), "10.0.0.0/31"),
		addr(iface("leaf01-eth1-1", "leaf01", "eth1/1", "spine01-eth1-1", [3]string{"spine01", "Ethernet1/1", "Verified"}), "10.0.0.1/31"),
		addr(iface("spine01-eth1-2", "spine01", "eth1/2", "leaf02-eth1-1", [3]string{"leaf02", "Ethernet1/1", "Verified"}), "10.0.0.2/31"),
		addr(iface("leaf02-eth1-1", "leaf02", "eth1/1", "spine01-eth1-2", [3]string{"spine01", "Ethernet1/2", "Verified"}), "10.0.0.3/31"),
		loopback("spine01-lo0", "spine01", "lo0", "10.1.0.1/32"),
		loopback("leaf01-lo0", "leaf01", "lo0", "10.1.0.11/32"),
		loopback("leaf02-lo0", "leaf02", "lo0", "10.1.0.12/32"),
		loopback("leaf01-lo1", "leaf01", "lo1", "10.1.1.11/32"),
		loopback("leaf02-lo1", "leaf02", "lo1", "10.1.1.12/32"),
		loopback("spine01-lo1", "spine01", "lo1", "10.1.0.100/32"),
		obj("Interface", "leaf01-eth1-10", "leaf01", map[string]any{"name": "eth1/10", "type": "Physical",
			"switchport": map[string]any{"mode": "Trunk", "allowedVlans": []any{int64(10)}, "nativeVlan": int64(1)}}, nil),
	}
	for _, d := range []struct{ dev, id string }{{"spine01", "10.1.0.1"}, {"leaf01", "10.1.0.11"}, {"leaf02", "10.1.0.12"}} {
		objs = append(objs, obj("BGP", d.dev+"-bgp", d.dev, map[string]any{"asNumber": int64(65110), "routerId": d.id}, nil))
	}
	peer := func(name, dev, to string, rr bool, state string) k8s.Object {
		evpn := map[string]any{"enabled": true}
		if rr {
			evpn["routeReflectorClient"] = true
		}
		return obj("BGPPeer", name, dev, map[string]any{"bgpRef": ref(dev + "-bgp"), "address": to, "asNumber": int64(65110),
			"localAddress": map[string]any{"interfaceRef": ref(dev + "-lo0")}, "addressFamilies": map[string]any{"l2vpnEvpn": evpn}},
			map[string]any{"sessionState": state})
	}
	objs = append(objs,
		peer("leaf01-spine01", "leaf01", "10.1.0.1", false, "Established"),
		peer("spine01-leaf01", "spine01", "10.1.0.11", true, "Established"),
		peer("leaf02-spine01", "leaf02", "10.1.0.1", false, "Idle"),
		peer("spine01-leaf02", "spine01", "10.1.0.12", true, "Active"),
	)
	ospf := func(dev string, ifs []string, nbrs ...map[string]any) k8s.Object {
		var refs []any
		for _, i := range ifs {
			refs = append(refs, map[string]any{"name": i, "area": "0.0.0.0", "passive": strings.Contains(i, "-lo")})
		}
		var ns []any
		for _, n := range nbrs {
			ns = append(ns, n)
		}
		return obj("OSPF", dev+"-ospf", dev, map[string]any{"instance": "UNDERLAY", "interfaceRefs": refs}, map[string]any{"neighbors": ns})
	}
	nbr := func(a, ifc string) map[string]any {
		return map[string]any{"address": a, "adjacencyState": "Full", "interfaceRef": ref(ifc)}
	}
	objs = append(objs,
		ospf("spine01", []string{"spine01-lo0", "spine01-eth1-1", "spine01-eth1-2"}, nbr("10.0.0.1", "spine01-eth1-1")),
		ospf("leaf01", []string{"leaf01-lo0", "leaf01-eth1-1"}, nbr("10.0.0.0", "leaf01-eth1-1")),
		ospf("leaf02", []string{"leaf02-lo0", "leaf02-eth1-1"}),
		obj("PIM", "spine01-pim", "spine01", map[string]any{"rendezvousPoints": []any{map[string]any{"address": "10.1.0.100"}},
			"interfaceRefs": []any{map[string]any{"name": "spine01-eth1-1", "mode": "Sparse"}}}, nil),
	)
	for _, l := range []string{"leaf01", "leaf02"} {
		objs = append(objs,
			obj("NetworkVirtualizationEdge", l+"-nve", l, map[string]any{"sourceInterfaceRef": ref(l + "-lo1"), "hostReachability": "BGP"}, nil),
			obj("VLAN", l+"-vlan-10", l, map[string]any{"id": int64(10)}, nil),
			obj("EVPNInstance", l+"-vxlan-100010", l, map[string]any{"vni": int64(100010), "type": "Bridged",
				"multicastGroupAddress": "239.1.1.100", "vlanRef": ref(l + "-vlan-10")}, nil))
	}
	return objs
}

func session(t *testing.T, g *Graph, proto, a, b string) *Session {
	t.Helper()
	for _, s := range g.Sessions {
		if s.Proto == proto && (s.A.Node == a && s.B.Node == b || s.A.Node == b && s.B.Node == a) {
			return s
		}
	}
	t.Fatalf("no %s session %s -- %s; sessions: %+v", proto, a, b, g.Sessions)
	return nil
}

func TestBGPSessionsPairBothEnds(t *testing.T) {
	g := Build(fabric(), nil)
	s := session(t, g, "bgp", "lab/leaf01", "lab/spine01")
	if s.State != SessionUp || s.A.Res == "" || s.B.Res == "" {
		t.Errorf("leaf01-spine01: %+v", s)
	}
	if !contains(s.Info, "iBGP") || !contains(s.Info, "L2VPN EVPN") {
		t.Errorf("info = %v", s.Info)
	}
	spine := s.A
	if spine.Node != "lab/spine01" {
		spine = s.B
	}
	if spine.Role != "route reflector" || spine.Address != "10.1.0.1" {
		t.Errorf("spine end = %+v", spine)
	}
	if s := session(t, g, "bgp", "lab/leaf02", "lab/spine01"); s.State != SessionDown {
		t.Errorf("leaf02-spine01 = %s", s.State)
	}
	n := 0
	for _, s := range g.Sessions {
		if s.Proto == "bgp" {
			n++
		}
	}
	if n != 2 {
		t.Errorf("%d BGP sessions, want 2 (one per pair)", n)
	}
	sp := deviceOf(t, g, "lab/spine01")
	if sp.Routing == nil || !sp.Routing.RR || sp.Routing.ASN != 65110 || !contains(sp.Routing.RP, "10.1.0.100") {
		t.Errorf("spine routing = %+v", sp.Routing)
	}
}

func TestPartialAndExternalBGP(t *testing.T) {
	objs := fabric()
	objs = append(objs,
		// leaf02 peers with leaf01, which has no BGPPeer back
		obj("BGPPeer", "leaf02-leaf01", "leaf02", map[string]any{"address": "10.1.0.11", "asNumber": int64(65110)}, nil),
		// leaf01 peers with an address nobody owns
		obj("BGPPeer", "leaf01-ext", "leaf01", map[string]any{"address": "198.51.100.7", "asNumber": int64(65000)}, nil))
	g := Build(objs, nil)
	if s := session(t, g, "bgp", "lab/leaf02", "lab/leaf01"); s.State != SessionPartial || !strings.Contains(s.Detail, "only leaf02") {
		t.Errorf("partial = %s %q", s.State, s.Detail)
	}
	s := session(t, g, "bgp", "lab/leaf01", "ext:198.51.100.7")
	if s.State != SessionUnknown || !contains(s.Info, "eBGP") {
		t.Errorf("external = %s %v", s.State, s.Info)
	}
}

func TestOSPFAdjacencies(t *testing.T) {
	g := Build(fabric(), nil)
	s := session(t, g, "ospf", "lab/spine01", "lab/leaf01")
	if s.State != SessionUp || s.Link == "" {
		t.Errorf("spine01-leaf01 = %+v", s)
	}
	// both ends in OSPF, nobody reports it
	if s := session(t, g, "ospf", "lab/spine01", "lab/leaf02"); s.State != SessionMissing {
		t.Errorf("spine01-leaf02 = %s", s.State)
	}
	// loopbacks are passive: no adjacency
	for _, s := range g.Sessions {
		if s.Proto == "ospf" && (strings.Contains(s.A.Port, "lo") || strings.Contains(s.B.Port, "lo")) {
			t.Errorf("adjacency on a loopback: %+v", s)
		}
	}
	p := portByName(t, g, "lab/leaf01", "lo0")
	if !contains(p.Iface.Protocols, "OSPF UNDERLAY area 0.0.0.0, passive") || !contains(p.Iface.Protocols, "BGP source") {
		t.Errorf("lo0 protocols = %v", p.Iface.Protocols)
	}
}

func TestSegments(t *testing.T) {
	g := Build(fabric(), nil)
	if len(g.Segments) != 1 {
		t.Fatalf("segments = %+v", g.Segments)
	}
	s := g.Segments[0]
	if s.VNI != 100010 || s.Type != "L2" || s.Group != "239.1.1.100" || len(s.Members) != 2 {
		t.Fatalf("segment = %+v", s)
	}
	l1, l2 := s.Members[0], s.Members[1]
	if l1.Device != "lab/leaf01" || l1.VTEP != "10.1.1.11" || l1.VLAN != 10 || len(l1.Ports) != 1 || l1.Ports[0] != "eth1/10" || l1.Detail != "" {
		t.Errorf("leaf01 = %+v", l1)
	}
	if len(l2.Ports) != 0 || !strings.Contains(l2.Detail, "no local member") {
		t.Errorf("leaf02 = %+v", l2)
	}
	if d := deviceOf(t, g, "lab/leaf01"); d.Overlay == nil || d.Overlay.VTEP != "10.1.1.11" || d.Overlay.Source != "lo1" {
		t.Errorf("leaf01 overlay = %+v", d.Overlay)
	}
	if p := portByName(t, g, "lab/leaf01", "eth1/10"); !contains(p.Iface.Protocols, "trunk VLANs 10") {
		t.Errorf("eth1/10 protocols = %v", p.Iface.Protocols)
	}
}

func TestBorderGateway(t *testing.T) {
	objs := fabric()
	objs = append(objs,
		addr(iface("leaf02-eth1-3", "leaf02", "eth1/3", ""), "10.255.255.1/30"),
		k8s.Object{Group: nxGroup, Kind: "BorderGateway", Namespace: "lab", Name: "leaf02-bgw",
			Spec: map[string]any{"deviceRef": ref("leaf02"), "multisiteId": int64(110), "sourceInterfaceRef": ref("leaf02-lo1"),
				"interconnectInterfaceRefs": []any{map[string]any{"name": "leaf02-eth1-3", "tracking": "DataCenterInterconnect"}},
				"bgpPeerRefs":               []any{map[string]any{"name": "leaf02-dci", "peerType": "FabricExternal"}}},
			Status: map[string]any{"conditions": []any{cond("Ready", "True", "Ready")}}},
		obj("BGPPeer", "leaf02-dci", "leaf02", map[string]any{"address": "10.255.255.0", "asNumber": int64(65000)}, nil),
	)
	objs[len(objs)-3].Annotations = map[string]string{k8s.DefaultGroup + "/" + NeighborRawAnnotation: "dci-rtr01::ethernet-1/1"}
	g := Build(objs, nil)
	d := deviceOf(t, g, "lab/leaf02")
	if d.Overlay == nil || d.Overlay.BGW == nil || d.Overlay.BGW.MultisiteID != 110 || len(d.Overlay.BGW.Interconnect) != 1 {
		t.Fatalf("bgw = %+v", d.Overlay)
	}
	// the DCI peer's address lies behind eth1/3, whose link goes to dci-rtr01
	if s := session(t, g, "bgp", "lab/leaf02", "ext:dci-rtr01"); !contains(s.Info, "eBGP") {
		t.Errorf("dci session = %+v", s)
	}
}

// secondSite adds a spine and a leaf in their own EVPN domain, carrying VNI
// 100010 too; bgw makes leaf03 and leaf02 border gateways.
func secondSite(bgw bool) []k8s.Object {
	objs := fabric()
	objs = append(objs,
		device("spine02", "spine02"), device("leaf03", "leaf03"),
		loopback("spine02-lo0", "spine02", "lo0", "10.2.0.1/32"),
		loopback("leaf03-lo0", "leaf03", "lo0", "10.2.0.11/32"),
		loopback("leaf03-lo1", "leaf03", "lo1", "10.2.1.11/32"),
		obj("BGP", "leaf03-bgp", "leaf03", map[string]any{"asNumber": int64(65120)}, nil),
		obj("BGP", "spine02-bgp", "spine02", map[string]any{"asNumber": int64(65120)}, nil),
		obj("NetworkVirtualizationEdge", "leaf03-nve", "leaf03", map[string]any{"sourceInterfaceRef": ref("leaf03-lo1")}, nil),
		obj("VLAN", "leaf03-vlan-10", "leaf03", map[string]any{"id": int64(10)}, nil),
		obj("EVPNInstance", "leaf03-vxlan-100010", "leaf03", map[string]any{"vni": int64(100010), "vlanRef": ref("leaf03-vlan-10")}, nil))
	evpn := map[string]any{"l2vpnEvpn": map[string]any{"enabled": true}}
	peer := func(name, dev, src, to string, asn int64) k8s.Object {
		return obj("BGPPeer", name, dev, map[string]any{"bgpRef": ref(dev + "-bgp"), "address": to, "asNumber": asn,
			"localAddress": map[string]any{"interfaceRef": ref(src)}, "addressFamilies": evpn}, map[string]any{"sessionState": "Established"})
	}
	objs = append(objs, peer("leaf03-spine02", "leaf03", "leaf03-lo0", "10.2.0.1", 65120), peer("spine02-leaf03", "spine02", "spine02-lo0", "10.2.0.11", 65120))
	if bgw {
		// an EVPN session between the two border gateways: it joins sites, not domains
		objs = append(objs, peer("leaf02-leaf03", "leaf02", "leaf02-lo0", "10.2.0.11", 65120), peer("leaf03-leaf02", "leaf03", "leaf03-lo0", "10.1.0.12", 65110))
		for _, x := range []struct{ dev, p string }{{"leaf02", "leaf02-leaf03"}, {"leaf03", "leaf03-leaf02"}} {
			objs = append(objs, k8s.Object{Group: nxGroup, Kind: "BorderGateway", Namespace: "lab", Name: x.dev + "-bgw",
				Spec:   map[string]any{"deviceRef": ref(x.dev), "multisiteId": int64(1), "bgpPeerRefs": []any{map[string]any{"name": x.p, "peerType": "FabricExternal"}}},
				Status: map[string]any{"conditions": []any{cond("Ready", "True", "Ready")}}})
		}
	}
	return objs
}

func TestTunnelsStayInTheirDomain(t *testing.T) {
	g := Build(secondSite(false), nil)
	s := g.Segments[0]
	if len(s.Domains) != 2 {
		t.Fatalf("domains = %v", s.Domains)
	}
	// leaf01 -- leaf02 only: leaf03 shares the VNI but no EVPN session
	if len(s.Tunnels) != 1 || s.Tunnels[0].A != "lab/leaf01" || s.Tunnels[0].B != "lab/leaf02" || s.Tunnels[0].Kind != "fabric" {
		t.Errorf("tunnels = %+v", s.Tunnels)
	}
	if !strings.Contains(s.Detail, "2 EVPN domains") {
		t.Errorf("detail = %q", s.Detail)
	}
}

func TestBorderGatewaysJoinDomains(t *testing.T) {
	g := Build(secondSite(true), nil)
	s := g.Segments[0]
	if len(s.Domains) != 2 {
		t.Fatalf("the BGW session must not merge the domains: %v", s.Domains)
	}
	kinds := map[string]string{}
	for _, x := range s.Tunnels {
		kinds[x.A+"--"+x.B] = x.Kind
	}
	if kinds["lab/leaf02--lab/leaf03"] != "multisite" || kinds["lab/leaf01--lab/leaf02"] != "fabric" || kinds["lab/leaf01--lab/leaf03"] != "" {
		t.Errorf("tunnels = %v", kinds)
	}
	// leaf01's domain has a border gateway (leaf02), so nothing is cut off
	if s.Detail != "" {
		t.Errorf("detail = %q", s.Detail)
	}
}

func deviceOf(t *testing.T, g *Graph, id string) *Device {
	t.Helper()
	for _, d := range g.Devices {
		if d.ID == id {
			return d
		}
	}
	t.Fatalf("no device %s", id)
	return nil
}

func portByName(t *testing.T, g *Graph, dev, name string) *Port {
	t.Helper()
	d := deviceOf(t, g, dev)
	for _, p := range append(append([]*Port{}, d.Ports...), d.Logical...) {
		if p.Name == name {
			return p
		}
	}
	t.Fatalf("no port %s on %s", name, dev)
	return nil
}

// withISIS swaps the fabric's OSPF for IS-IS (level 2, area 49.0001), as the
// operator reports it: conditions only, no neighbors.
func withISIS(objs []k8s.Object, level func(dev string) string) []k8s.Object {
	var out []k8s.Object
	for _, o := range objs {
		if o.Kind != "OSPF" {
			out = append(out, o)
		}
	}
	isis := func(dev, sys string, ifs ...string) k8s.Object {
		var refs []any
		for _, i := range ifs {
			refs = append(refs, ref(i))
		}
		return obj("ISIS", dev+"-isis", dev, map[string]any{"instance": "UNDERLAY", "type": level(dev),
			"networkEntityTitle": "49.0001.0100.0000." + sys + ".00", "interfaceRefs": refs}, nil)
	}
	return append(out,
		isis("spine01", "0001", "spine01-lo0", "spine01-eth1-1", "spine01-eth1-2"),
		isis("leaf01", "0011", "leaf01-lo0", "leaf01-eth1-1"),
		isis("leaf02", "0012", "leaf02-lo0", "leaf02-eth1-1"))
}

func level2(string) string { return "Level2" }

func TestISISAdjacencies(t *testing.T) {
	g := Build(withISIS(fabric(), level2), nil)
	s := session(t, g, "isis", "lab/spine01", "lab/leaf01")
	if s.State != SessionInferred || s.Link == "" || s.A.Res == "" || s.B.Res == "" {
		t.Errorf("spine01-leaf01 = %+v", s)
	}
	if !contains(s.Info, "Level2") || !contains(s.Info, "instance UNDERLAY") {
		t.Errorf("info = %v", s.Info)
	}
	for _, x := range g.Sessions {
		if x.Proto == "ospf" {
			t.Errorf("OSPF adjacency without OSPF: %+v", x)
		}
	}
	// level 1 against level 2: no adjacency
	g = Build(withISIS(fabric(), func(dev string) string {
		if dev == "leaf02" {
			return "Level1"
		}
		return "Level2"
	}), nil)
	if s := session(t, g, "isis", "lab/spine01", "lab/leaf02"); s.State != SessionMissing || !strings.Contains(s.Detail, "levels don't match") {
		t.Errorf("level mismatch = %s %q", s.State, s.Detail)
	}
	// IS-IS config failing to apply on leaf01 and leaf02 (the device keeps
	// the earlier config): leaf01's loopback BGP session to spine01 is
	// established, so that adjacency still counts; leaf02's isn't, so its
	// adjacency is unknown
	objs := withISIS(fabric(), level2)
	for i := range objs {
		if objs[i].Kind == "ISIS" && (objs[i].Name == "leaf01-isis" || objs[i].Name == "leaf02-isis") {
			c := cond("Configured", "False", "InvalidArgument")
			c["message"] = "set rpc failed"
			objs[i].Status["conditions"] = []any{cond("Ready", "False", "NotReady"), c}
		}
	}
	g = Build(objs, nil)
	if s := session(t, g, "isis", "lab/spine01", "lab/leaf01"); s.State != SessionInferred ||
		!strings.Contains(s.Detail, "IS-IS on leaf01 isn't ready (Configured InvalidArgument: set rpc failed)") || !strings.Contains(s.Detail, "BGP between") {
		t.Errorf("leaf01, BGP up = %s %q", s.State, s.Detail)
	}
	if s := session(t, g, "isis", "lab/spine01", "lab/leaf02"); s.State != SessionUnknown || !strings.Contains(s.Detail, "IS-IS on leaf02 isn't ready") {
		t.Errorf("leaf02, BGP down = %s %q", s.State, s.Detail)
	}
}

func TestISISLevels(t *testing.T) {
	for _, c := range []struct {
		la, na, lb, nb string
		ok             bool
	}{
		{"Level2", "", "Level1-2", "", true},
		{"Level1", "49.0001.0100.0000.0001.00", "Level1-2", "49.0001.0100.0000.0002.00", true},
		{"Level1", "49.0001.0100.0000.0001.00", "Level1", "49.0002.0100.0000.0002.00", false},
		{"Level1", "", "Level2", "", false},
	} {
		if got := isisLevels(c.la, c.na, c.lb, c.nb) == ""; got != c.ok {
			t.Errorf("%+v: ok = %v", c, got)
		}
	}
}
