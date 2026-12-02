package topology

import (
	"strings"
	"testing"

	"github.com/UniverseDevel/Canopy/internal/k8s"
)

// upAll marks every OSPF adjacency up (fabric() leaves spine01-leaf02 unreported).
func upAll(g *Graph) {
	for _, s := range g.Sessions {
		if s.Proto == "ospf" {
			s.State = SessionUp
		}
	}
}

func TestTraceWithinADomain(t *testing.T) {
	g := Build(fabric(), nil)
	from, to := TraceEnd{Node: "lab/leaf01", Port: "eth1/10"}, TraceEnd{Node: "lab/leaf02", Port: "eth1/5"}
	// the underlay to leaf02 isn't up: no path
	if tr := g.TraceFrame(100010, from, to); tr.Kind != "blocked" || !strings.Contains(tr.Blocked, "no underlay path") {
		t.Fatalf("expected blocked, got %s %q", tr.Kind, tr.Blocked)
	}
	upAll(g)
	tr := g.TraceFrame(100010, from, to)
	if tr.Kind != "fabric" || len(tr.Paths) != 1 {
		t.Fatalf("trace = %s %q, %d paths", tr.Kind, tr.Blocked, len(tr.Paths))
	}
	p := tr.Paths[0]
	if len(p) != 3 || p[0].Node != "lab/leaf01" || p[1].Node != "lab/spine01" || p[2].Node != "lab/leaf02" {
		t.Fatalf("hops = %+v", p)
	}
	if p[0].In != "eth1/10" || p[0].Out != "eth1/1" || p[0].Wrap != "encap" || p[1].Role != "spine (transit)" || p[2].Wrap != "decap" || p[2].Out != "eth1/5" {
		t.Errorf("hops = %+v %+v %+v", p[0], p[1], p[2])
	}
	// on the fabric: outer IPv4 between the VTEPs, UDP 4789, VXLAN with the VNI
	var outer []string
	for _, h := range p[0].Headers {
		if h.Outer {
			outer = append(outer, h.Layer+" "+h.Text)
		}
	}
	if len(outer) != 4 || !strings.Contains(outer[1], "10.1.1.11 → 10.1.1.12") || !strings.Contains(outer[3], "VNI 100010") {
		t.Errorf("outer headers = %v", outer)
	}
	// after the egress VTEP: the inner frame only
	for _, h := range p[2].Headers {
		if h.Outer {
			t.Errorf("outer header after decap: %+v", h)
		}
	}
	if tr.BUM == nil || tr.BUM.Group != "239.1.1.100" || len(tr.BUM.RP) != 1 || tr.BUM.RP[0] != "spine01" {
		t.Errorf("bum = %+v", tr.BUM)
	}
}

func TestTraceTaggedOnTrunk(t *testing.T) {
	g := Build(fabric(), nil)
	tr := g.TraceFrame(100010, TraceEnd{Node: "lab/leaf01", Port: "eth1/10"}, TraceEnd{Node: "lab/leaf01", Port: "eth1/10"})
	if tr.Kind != "local" {
		t.Fatalf("kind = %s", tr.Kind)
	}
	found := false
	for _, h := range tr.Paths[0][0].Headers {
		found = found || h.Layer == "802.1Q" && h.Text == "VLAN 10"
	}
	if !found {
		t.Errorf("eth1/10 is a trunk carrying VLAN 10: the frame leaves tagged: %+v", tr.Paths[0][0].Headers)
	}
}

func TestTraceAcrossDomains(t *testing.T) {
	g := Build(secondSite(false), nil)
	tr := g.TraceFrame(100010, TraceEnd{Node: "lab/leaf01", Port: "eth1/10"}, TraceEnd{Node: "lab/leaf03", Port: "eth1/10"})
	if tr.Kind != "blocked" || !strings.Contains(tr.Blocked, "different EVPN domains") {
		t.Errorf("without gateways: %s %q", tr.Kind, tr.Blocked)
	}
}

func TestTraceThroughBorderGateways(t *testing.T) {
	objs := secondSite(true)
	// DCI: leaf02 eth1/3 and leaf03 eth1/3 to the same unmanaged router, as
	// the gateways' interconnect ports
	dci := func(name, dev, peerPort string) k8s.Object {
		o := addr(iface(name, dev, "eth1/3", ""), "10.255.255.1/30")
		o.Annotations = map[string]string{NeighborRawAnnotation: "dci01::" + peerPort}
		return o
	}
	objs = append(objs, dci("leaf02-eth1-3", "leaf02", "e1-1"), dci("leaf03-eth1-3", "leaf03", "e1-2"))
	for i := range objs {
		if objs[i].Kind == "BorderGateway" {
			dev := objs[i].Spec["deviceRef"].(map[string]any)["name"].(string)
			objs[i].Spec["interconnectInterfaceRefs"] = []any{map[string]any{"name": dev + "-eth1-3"}}
			objs[i].Spec["sourceInterfaceRef"] = ref(dev + "-lo1")
		}
	}
	g := Build(objs, nil)
	upAll(g)
	tr := g.TraceFrame(100010, TraceEnd{Node: "lab/leaf01", Port: "eth1/10"}, TraceEnd{Node: "lab/leaf03", Port: "eth1/10"})
	if tr.Kind != "multisite" || len(tr.Paths) == 0 {
		t.Fatalf("trace = %s %q", tr.Kind, tr.Blocked)
	}
	var nodes, wraps []string
	for _, h := range tr.Paths[0] {
		nodes = append(nodes, nodeShort(h.Node))
		wraps = append(wraps, h.Wrap)
	}
	// leaf01 wraps, spine01 transits, leaf02 (BGW) re-wraps, the DCI router
	// routes, leaf03 (BGW, the destination) unwraps
	if strings.Join(nodes, ",") != "leaf01,spine01,leaf02,dci01,leaf03" {
		t.Errorf("nodes = %v", nodes)
	}
	if strings.Join(wraps, ",") != "encap,,reencap,,decap" {
		t.Errorf("wraps = %v", wraps)
	}
}

func TestTraceStartsAndEndsAtHosts(t *testing.T) {
	objs := fabric()
	for i := range objs {
		if objs[i].Name == "leaf01-eth1-10" {
			objs[i].Annotations = map[string]string{NeighborRawAnnotation: "host01::eth1"}
		}
	}
	g := Build(objs, nil)
	upAll(g)
	tr := g.TraceFrame(100010, TraceEnd{Node: "lab/leaf01", Port: "eth1/10"}, TraceEnd{Node: "lab/leaf02", Port: "eth1/5"})
	p := tr.Paths[0]
	if tr.FromHost != "host01" || p[0].Node != "ext:host01" || p[0].Role != "source host" || p[0].Link == "" {
		t.Fatalf("first hop = %+v (fromHost %q)", p[0], tr.FromHost)
	}
	if p[1].Node != "lab/leaf01" || tr.ToHost != "" {
		t.Errorf("second hop = %+v, toHost %q", p[1], tr.ToHost)
	}
	// the host sends the frame tagged: eth1/10 is a trunk for VLAN 10
	tag := false
	for _, h := range p[0].Headers {
		tag = tag || h.Layer == "802.1Q"
	}
	if !tag {
		t.Errorf("host headers = %+v", p[0].Headers)
	}
}
