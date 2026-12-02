package fixtures

import (
	"fmt"
	"strings"
	"testing"
)

func fx(file string, crs ...map[string]any) *Fixture { return &Fixture{File: file, CRs: crs} }

func cr(kind string, spec map[string]any) map[string]any {
	return map[string]any{"kind": kind, "spec": spec}
}

func TestPickPrefersTheFixtureTestingTheKind(t *testing.T) {
	all := []*Fixture{
		// a BGP peer fixture that also holds the Interface it needs
		fx("bgp_peer.txtar", cr("Interface", map[string]any{"name": "lo0", "type": "Loopback"}), cr("BGP", nil), cr("BGPPeer", map[string]any{"address": "x"})),
		fx("interface_loopback.txtar", cr("Interface", map[string]any{"name": "lo0", "type": "Loopback", "ipv4": map[string]any{"addresses": []any{"a"}}})),
		fx("interface_physical_ipv4.txtar", cr("Interface", map[string]any{"name": "eth1/1", "type": "Physical", "mtu": 9216, "ipv4": map[string]any{"addresses": []any{"a"}}})),
		fx("interface_physical_switchport_trunk.txtar", cr("InterfaceConfig", nil),
			cr("Interface", map[string]any{"name": "eth1/1", "type": "Physical", "switchport": map[string]any{"mode": "Trunk", "allowedVlans": []any{10}}})),
	}
	cases := []struct {
		spec map[string]any
		want string
	}{
		{map[string]any{"name": "lo1", "type": "Loopback", "ipv4": map[string]any{"addresses": []any{"b"}}}, "interface_loopback.txtar"},
		{map[string]any{"name": "eth1/2", "type": "Physical", "mtu": 9216, "ipv4": map[string]any{"addresses": []any{"b"}}}, "interface_physical_ipv4.txtar"},
		{map[string]any{"name": "eth1/10", "type": "Physical", "switchport": map[string]any{"mode": "Trunk", "allowedVlans": []any{10}, "nativeVlan": 1}}, "interface_physical_switchport_trunk.txtar"},
	}
	for _, c := range cases {
		got, alt := Pick(all, "Interface", c.spec)
		if got == nil || got.File != c.want {
			t.Errorf("spec %v: picked %v, want %s", c.spec, got, c.want)
		}
		if len(alt) != 3 {
			t.Errorf("alternates = %v", alt)
		}
	}
	// BGPPeer is tested only by bgp_peer.txtar
	if got, _ := Pick(all, "BGPPeer", map[string]any{"address": "y"}); got == nil || got.File != "bgp_peer.txtar" {
		t.Errorf("BGPPeer: %v", got)
	}
	// BGP is in a fixture, but none tests it: it still qualifies
	if got, _ := Pick(all, "BGP", nil); got == nil || got.Primary() != "BGPPeer" {
		t.Errorf("BGP: %v", got)
	}
	if got, _ := Pick(all, "VLAN", nil); got != nil {
		t.Errorf("VLAN: %v", got)
	}
}

func TestExpectedSkipsWhatTheResourceDoesntSet(t *testing.T) {
	f := &Fixture{File: "x.txtar",
		CRs: []map[string]any{
			cr("VLAN", map[string]any{"id": 100, "name": "foobar"}),
			cr("EVPNInstance", map[string]any{"vni": 10100, "vlanRef": map[string]any{"name": "v"}}),
		},
		Expect: map[string]any{"System": map[string]any{
			"bd-items": map[string]any{"BD-list": []any{map[string]any{"name": "foobar", "fabEncap": "vlan-100", "accEncap": "vxlan-10100"}}},
			"evpn":     map[string]any{"vni": "10100", "mode": "bridged"},
		}},
	}
	leaves, _, err := Expected(f, "EVPNInstance", map[string]any{"vni": 100010, "vlanRef": map[string]any{"name": "v10"}})
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Leaf{}
	for _, l := range leaves {
		got[l.FixturePath] = l
	}
	// mapped from the live spec
	if l := got["/System/evpn/vni"]; l.Skip != "" || fmt.Sprint(l.Value) != "100010" {
		t.Errorf("vni = %+v", l)
	}
	// a constant: compared as is
	if l := got["/System/evpn/mode"]; l.Skip != "" {
		t.Errorf("mode = %+v", l)
	}
	skipped := 0
	for _, l := range leaves {
		if l.Skip != "" {
			skipped++
		}
		// the composite value got the live VNI
		if strings.HasSuffix(l.FixturePath, "accEncap") && fmt.Sprint(l.Value) != "vxlan-100010" {
			t.Errorf("accEncap = %v", l.Value)
		}
	}
	// name foobar and vlan-100 come from the fixture's VLAN, which this
	// resource doesn't configure
	if skipped < 2 {
		t.Errorf("skipped %d leaves, want the VLAN's name and fabEncap: %+v", skipped, leaves)
	}
}

func TestToken(t *testing.T) {
	if !containsToken("vxlan-10100", "10100") || containsToken("110100", "10100") || containsToken("vlan-1001", "100") {
		t.Error("containsToken")
	}
	if replaceToken("vxlan-10100", "10100", "100010") != "vxlan-100010" {
		t.Error("replaceToken")
	}
}

func TestDependencyPaths(t *testing.T) {
	bgp := &Fixture{File: "bgp.txtar", CRs: []map[string]any{cr("BGP", nil)},
		Expect: map[string]any{"System": map[string]any{"af": map[string]any{"maxEcmp": "1"}}}}
	peer := &Fixture{File: "bgppeer.txtar", CRs: []map[string]any{cr("BGP", nil), cr("BGPPeer", nil)},
		Expect: map[string]any{"System": map[string]any{"af": map[string]any{"maxEcmp": "1"}, "peer": map[string]any{"asn": "1"}}}}
	dep := peer.DependencyPaths([]*Fixture{bgp, peer}, "BGPPeer")
	if dep["/System/af/maxEcmp"] != "BGP" || dep["/System/peer/asn"] != "" {
		t.Errorf("dep = %v", dep)
	}
	if NormPath("/a/L-list[name=x]/b/M-list[id=1]/c") != "/a/L-list[*]/b/M-list[*]/c" {
		t.Error(NormPath("/a/L-list[name=x]/b/M-list[id=1]/c"))
	}
}

func TestBoolDiff(t *testing.T) {
	f := &Fixture{CRs: []map[string]any{cr("OSPF", map[string]any{"logAdjacencyChanges": false, "x": true})}}
	got := BoolDiff(f, "OSPF", map[string]any{"logAdjacencyChanges": true, "x": true})
	if len(got) != 1 || got[0] != "logAdjacencyChanges" {
		t.Errorf("got %v", got)
	}
}

func TestExtraValues(t *testing.T) {
	f := &Fixture{CRs: []map[string]any{cr("NetworkVirtualizationEdge", map[string]any{"hostReachability": "BGP"})}}
	got := ExtraValues(f, "NetworkVirtualizationEdge", map[string]any{"hostReachability": "BGP",
		"anycastGateway": map[string]any{"virtualMAC": "00:00:11:11:22:22"}, "multicastGroups": map[string]any{"l2": "239.1.0.1/32"}})
	if got["00:00:11:11:22:22"] != "anycastGateway.virtualMAC" || got["239.1.0.1"] != "multicastGroups.l2" || got["BGP"] != "" {
		t.Errorf("got %v", got)
	}
}
