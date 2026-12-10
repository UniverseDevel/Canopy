package topology

import (
	"fmt"
	"sort"
	"strings"
)

// Path trace (phase 6a): how a frame on an overlay segment travels from one
// port to another, hop by hop, with the headers it carries on each stretch.
// It is computed from the graph alone (what the operator configures and
// reports): the segment's members and VTEPs, the OSPF and IS-IS adjacencies
// that are up or inferred (the underlay), the EVPN domains and the border gateways. It shows every
// equal-cost underlay path, since a flow takes one of them by its hash.

// TraceEnd is where a frame enters or leaves: a port on a Device.
type TraceEnd struct {
	Node string `json:"node"`
	Port string `json:"port"`
}

// Trace is the result.
type Trace struct {
	VNI      int64    `json:"vni"`
	VLAN     int64    `json:"vlan,omitempty"`
	From     TraceEnd `json:"from"`
	To       TraceEnd `json:"to"`
	FromHost string   `json:"fromHost,omitempty"` // the host behind From's port
	ToHost   string   `json:"toHost,omitempty"`
	Kind     string   `json:"kind"` // local (same device), fabric (one EVPN domain), multisite (through border gateways), blocked
	Blocked  string   `json:"blocked,omitempty"`
	Paths    [][]*Hop `json:"paths"` // one per equal-cost path
	BUM      *BUM     `json:"bum,omitempty"`
	Notes    []string `json:"notes,omitempty"`
}

// Hop is one device on the way.
type Hop struct {
	Node    string    `json:"node"`
	In      string    `json:"in,omitempty"`   // port the frame or packet arrives on
	Out     string    `json:"out,omitempty"`  // port it leaves on
	Link    string    `json:"link,omitempty"` // the link it leaves over
	Role    string    `json:"role"`           // ingress VTEP, spine (transit), egress VTEP, border gateway, DCI (not managed), bridge
	Action  string    `json:"action"`
	Headers []*Header `json:"headers"`        // as it leaves this hop, outermost first
	Wrap    string    `json:"wrap,omitempty"` // encap, decap, reencap: what happens to the headers here
}

// Header is one header of the stack.
type Header struct {
	Layer string `json:"layer"` // Ethernet, 802.1Q, IPv4, UDP, VXLAN, payload
	Text  string `json:"text"`
	Outer bool   `json:"outer,omitempty"` // added by the overlay
}

// BUM is how broadcast, unknown unicast and multicast (an ARP request) travel.
type BUM struct {
	Mode      string   `json:"mode"` // multicast, ingress-replication
	Group     string   `json:"group,omitempty"`
	RP        []string `json:"rp,omitempty"`        // devices holding the rendezvous point
	Receivers []string `json:"receivers,omitempty"` // VTEPs of the segment in the same domain
	Text      string   `json:"text"`
}

type adj struct {
	to, port, peerPort, link, proto string
	inferred                        bool // an IS-IS adjacency nobody reports
}

const maxPaths = 8

// TraceFrame traces a frame on a segment (by VNI) between two ports. When a
// port's link leads to a host (an unmanaged neighbor), the host is the first
// or last hop.
func (g *Graph) TraceFrame(vni int64, from, to TraceEnd) *Trace {
	t := g.traceFrame(vni, from, to)
	if t.Kind != "blocked" {
		g.addHosts(t)
	}
	return t
}

// hostAt is the unmanaged neighbor behind a Device port, with its port and
// the link.
func (g *Graph) hostAt(e TraceEnd) (node, port, link string) {
	for _, l := range g.Links {
		for _, x := range [][2]Endpoint{{l.A, l.B}, {l.B, l.A}} {
			if x[0].Node == e.Node && PortKey(x[0].Port) == PortKey(e.Port) && strings.HasPrefix(x[1].Node, "ext:") {
				return x[1].Node, x[1].Port, l.ID
			}
		}
	}
	return "", "", ""
}

func (g *Graph) addHosts(t *Trace) {
	var dev *Device
	for _, d := range g.Devices {
		if d.ID == t.From.Node {
			dev = d
		}
	}
	if h, hp, l := g.hostAt(t.From); h != "" {
		t.FromHost = nodeShort(h)
		hs := []*Header{{Layer: "Ethernet", Text: "source host → destination host"}}
		if tagged(dev, t.From.Port, t.VLAN) {
			hs = append(hs, &Header{Layer: "802.1Q", Text: fmt.Sprintf("VLAN %d", t.VLAN)})
		}
		hs = append(hs, &Header{Layer: "payload", Text: "IP packet / ARP"})
		for i, p := range t.Paths {
			hop := &Hop{Node: h, Out: hp, Link: l, Role: "source host", Headers: hs,
				Action: fmt.Sprintf("sends the frame to %s %s", nodeShort(t.From.Node), t.From.Port)}
			t.Paths[i] = append([]*Hop{hop}, p...)
		}
	}
	if h, hp, l := g.hostAt(t.To); h != "" {
		t.ToHost = nodeShort(h)
		for i, p := range t.Paths {
			p[len(p)-1].Link = l
			t.Paths[i] = append(p, &Hop{Node: h, In: hp, Role: "destination host", Headers: []*Header{},
				Action: "receives the frame: the overlay is invisible to it, as if both hosts sat on one switch"})
		}
	}
}

func (g *Graph) traceFrame(vni int64, from, to TraceEnd) *Trace {
	t := &Trace{VNI: vni, From: from, To: to, Paths: [][]*Hop{}}
	var seg *Segment
	for _, s := range g.Segments {
		if s.VNI == vni {
			seg = s
		}
	}
	if seg == nil {
		return t.block(fmt.Sprintf("no segment with VNI %d", vni))
	}
	src, dst := member(seg, from.Node), member(seg, to.Node)
	switch {
	case src == nil:
		return t.block(fmt.Sprintf("%s doesn't carry VNI %d", nodeShort(from.Node), vni))
	case dst == nil:
		return t.block(fmt.Sprintf("%s doesn't carry VNI %d", nodeShort(to.Node), vni))
	}
	t.VLAN = src.VLAN
	devs := map[string]*Device{}
	for _, d := range g.Devices {
		devs[d.ID] = d
	}
	inner := func(port TraceEnd, vlan int64) []*Header {
		hs := []*Header{{Layer: "Ethernet", Text: "source host → destination host (inner frame)"}}
		if tagged(devs[port.Node], port.Port, vlan) {
			hs = append(hs, &Header{Layer: "802.1Q", Text: fmt.Sprintf("VLAN %d", vlan)})
		}
		return append(hs, &Header{Layer: "payload", Text: "IP packet / ARP"})
	}
	if src.Device == dst.Device {
		t.Kind = "local"
		t.Paths = append(t.Paths, []*Hop{{Node: from.Node, In: from.Port, Out: to.Port, Role: "bridge",
			Action:  fmt.Sprintf("bridges the frame in VLAN %d from %s to %s; it never leaves the device", src.VLAN, from.Port, to.Port),
			Headers: inner(to, dst.VLAN)}})
		return t
	}
	if src.VTEP == "" || dst.VTEP == "" {
		return t.block("both devices need a VTEP (an NVE source address) to carry the frame over the fabric")
	}
	under := g.underlay()
	vx := func(a, b string) []*Header {
		return []*Header{
			{Layer: "Ethernet", Text: "router MAC → next hop (rewritten on every hop)", Outer: true},
			{Layer: "IPv4", Text: a + " → " + b, Outer: true},
			{Layer: "UDP", Text: "dst port 4789 (src port: a hash of the inner frame, which picks the path)", Outer: true},
			{Layer: "VXLAN", Text: fmt.Sprintf("VNI %d", vni), Outer: true},
			{Layer: "Ethernet", Text: "source host → destination host (inner frame)"},
			{Layer: "payload", Text: "IP packet / ARP"},
		}
	}
	// one stretch over the underlay between two VTEPs of a domain
	inferred := false // a path uses an IS-IS adjacency that is only inferred
	stretch := func(a, b *SegmentMember, encapAt, decapAt string) [][]*Hop {
		var out [][]*Hop
		for _, p := range under.paths(a.Device, b.Device) {
			var hops []*Hop
			for i, step := range p {
				h := &Hop{Node: step.node, In: step.in, Out: step.out, Link: step.link, Headers: vx(a.VTEP, b.VTEP)}
				switch {
				case i == 0:
					h.Role, h.Wrap = "ingress VTEP", encapAt
					h.Action = fmt.Sprintf("looks up the destination in VLAN %d: behind VTEP %s; wraps the frame in VXLAN (VNI %d) and routes it %s → %s out of %s", a.VLAN, b.VTEP, vni, a.VTEP, b.VTEP, step.out)
				case i == len(p)-1:
					h.Role, h.Wrap = "egress VTEP", decapAt
					h.Action = fmt.Sprintf("receives VXLAN for its own address %s, VNI %d → VLAN %d", b.VTEP, vni, b.VLAN)
				default:
					h.Role = "spine (transit)"
					h.Action = fmt.Sprintf("routes the outer packet to %s (%s); doesn't look inside", b.VTEP, protoName(step.proto))
				}
				inferred = inferred || step.inferred
				hops = append(hops, h)
			}
			out = append(out, hops)
		}
		return out
	}
	if src.Domain != "" && src.Domain == dst.Domain {
		t.Kind = "fabric"
		paths := stretch(src, dst, "encap", "decap")
		if len(paths) == 0 {
			return t.block(fmt.Sprintf("no underlay path from %s to %s: no chain of OSPF or IS-IS adjacencies that are up%s", nodeShort(src.Device), nodeShort(dst.Device), g.underlayWhy(src.Device, dst.Device)))
		}
		for _, p := range paths {
			first, last := p[0], p[len(p)-1]
			first.In = from.Port
			last.Out = to.Port
			last.Headers = inner(to, dst.VLAN)
			last.Action += fmt.Sprintf("; unwraps it and sends the frame out of %s", to.Port)
		}
		t.Paths = paths
		t.BUM = g.bum(seg, src)
		t.noteInferred(inferred)
		if len(paths) > 1 {
			t.Notes = append(t.Notes, fmt.Sprintf("%d equal-cost underlay paths: a flow takes one, chosen by the hash of its headers (the outer UDP source port carries the inner flow's hash)", len(paths)))
		}
		return t
	}
	// different domains: through the border gateways
	bgwA, bgwB := gateway(seg, src.Domain), gateway(seg, dst.Domain)
	if src.Domain == "" || dst.Domain == "" {
		return t.block("a device isn't in an EVPN domain (no BGP session carrying L2VPN EVPN)")
	}
	if bgwA == nil || bgwB == nil {
		return t.block(fmt.Sprintf("%s and %s are in different EVPN domains (of %s and %s), and no border gateway carrying VNI %d joins them; the frame stays in its own site",
			nodeShort(src.Device), nodeShort(dst.Device), src.Domain, dst.Domain, vni))
	}
	t.Kind = "multisite"
	var legA, legB [][]*Hop
	if bgwA.Device == src.Device {
		legA = [][]*Hop{nil}
	} else {
		legA = stretch(src, bgwA, "encap", "decap")
	}
	dci := g.dci(bgwA, bgwB, vni, vx)
	if bgwB.Device == dst.Device {
		legB = [][]*Hop{nil}
	} else {
		legB = stretch(bgwB, dst, "encap", "decap")
	}
	noLeg := func(a, b *SegmentMember, gw string) *Trace {
		return t.block(fmt.Sprintf("no underlay path from %s to %s (%s): no chain of OSPF or IS-IS adjacencies that are up%s",
			nodeShort(a.Device), nodeShort(b.Device), gw, g.underlayWhy(a.Device, b.Device)))
	}
	switch {
	case len(legA) == 0:
		return noLeg(src, bgwA, "its border gateway")
	case len(legB) == 0:
		return noLeg(bgwB, dst, "the far site's border gateway to the destination")
	case dci == nil:
		var none []string
		for _, m := range []*SegmentMember{bgwA, bgwB} {
			if g.dciPort(m) == "" {
				none = append(none, nodeShort(m.Device))
			}
		}
		verb := "has"
		if len(none) > 1 {
			verb = "have"
		}
		return t.block(fmt.Sprintf("no DCI between the border gateways: %s %s no interconnect port linked to an unmanaged router (the DCI)", strings.Join(none, " and "), verb))
	}
	for _, a := range legA {
		for _, b := range legB {
			if len(t.Paths) >= maxPaths {
				break
			}
			var p []*Hop
			p = append(p, a...)
			// the gateway on site A: end of leg A (or the source itself), start of the DCI
			gwA := &Hop{Node: bgwA.Device, Role: "border gateway", Wrap: "reencap", Out: dci[0].Out, Link: dci[0].Link, Headers: dci[0].Headers,
				Action: fmt.Sprintf("unwraps the frame from its own site and wraps it again towards the other site's gateway: %s → %s", bgwA.VTEP, bgwB.VTEP)}
			if len(a) > 0 {
				gwA.In = a[len(a)-1].In
				p = p[:len(p)-1]
			} else {
				gwA.In, gwA.Wrap = from.Port, "encap"
				gwA.Action = fmt.Sprintf("wraps the frame in VXLAN (VNI %d) towards the other site's gateway: %s → %s", vni, bgwA.VTEP, bgwB.VTEP)
			}
			p = append(p, gwA)
			p = append(p, dci[1:len(dci)-1]...)
			gwB := &Hop{Node: bgwB.Device, Role: "border gateway", Wrap: "reencap", In: dci[len(dci)-1].In,
				Action: fmt.Sprintf("unwraps the frame from the other site and wraps it again into its own: %s → %s", bgwB.VTEP, dst.VTEP)}
			if len(b) > 0 {
				gwB.Out, gwB.Link, gwB.Headers = b[0].Out, b[0].Link, b[0].Headers
				p = append(p, gwB)
				p = append(p, b[1:]...)
				last := p[len(p)-1]
				last.Out, last.Headers = to.Port, inner(to, dst.VLAN)
				last.Action += fmt.Sprintf("; unwraps it and sends the frame out of %s", to.Port)
			} else {
				gwB.Out, gwB.Wrap, gwB.Headers = to.Port, "decap", inner(to, dst.VLAN)
				gwB.Action = fmt.Sprintf("unwraps the frame from the other site, VNI %d → VLAN %d, and sends it out of %s", vni, dst.VLAN, to.Port)
				p = append(p, gwB)
			}
			t.Paths = append(t.Paths, p)
		}
	}
	t.noteInferred(inferred)
	t.Notes = append(t.Notes, "between sites the frame is wrapped three times: in site A to its border gateway, between the gateways over the DCI, and in site B from its gateway")
	return t
}

// underlayWhy names an adjacency of either device that the underlay can't
// use, and why, so a blocked trace points at the cause.
func (g *Graph) underlayWhy(devs ...string) string {
	for _, dev := range devs {
		for _, s := range g.Sessions {
			if s.Proto != "ospf" && s.Proto != "isis" || s.State == SessionUp || s.State == SessionInferred {
				continue
			}
			if s.A.Node != dev && s.B.Node != dev {
				continue
			}
			why := fmt.Sprintf(". %s %s %s — %s %s is %s", protoName(s.Proto), nodeShort(s.A.Node), s.A.Port, nodeShort(s.B.Node), s.B.Port, s.State)
			if s.Detail != "" {
				why += ": " + s.Detail
			}
			return why
		}
	}
	return ""
}

func (t *Trace) noteInferred(inferred bool) {
	if inferred {
		t.Notes = append(t.Notes, "the path assumes IS-IS adjacencies that are only inferred: the ISIS objects report no adjacency state, so Canopy can't confirm them")
	}
}

func protoName(p string) string {
	if p == "isis" {
		return "IS-IS"
	}
	return strings.ToUpper(p)
}

func (t *Trace) block(why string) *Trace {
	t.Kind, t.Blocked = "blocked", why
	return t
}

func member(s *Segment, dev string) *SegmentMember {
	for _, m := range s.Members {
		if m.Device == dev {
			return m
		}
	}
	return nil
}

func gateway(s *Segment, domain string) *SegmentMember {
	for _, m := range s.Members {
		if m.BGW && m.Domain == domain && m.VTEP != "" {
			return m
		}
	}
	return nil
}

// tagged: the frame carries an 802.1Q tag on a trunk port, unless the VLAN is
// the native one.
func tagged(d *Device, port string, vlan int64) bool {
	if d == nil {
		return false
	}
	for _, p := range d.Ports {
		if p.Name == port && p.Iface != nil && p.Iface.Switchport != nil {
			sp := p.Iface.Switchport
			return sp.Mode == "Trunk" && sp.NativeVLAN != vlan
		}
	}
	return false
}

// underlay is the routed fabric: Devices joined by OSPF adjacencies that are
// up and IS-IS adjacencies that are up or inferred.
type underlayGraph map[string][]adj

func (g *Graph) underlay() underlayGraph {
	u := underlayGraph{}
	for _, s := range g.Sessions {
		usable := s.State == SessionUp || s.Proto == "isis" && s.State == SessionInferred
		if s.Proto != "ospf" && s.Proto != "isis" || !usable || s.Link == "" {
			continue
		}
		inf := s.State == SessionInferred
		u[s.A.Node] = append(u[s.A.Node], adj{to: s.B.Node, port: s.A.Port, peerPort: s.B.Port, link: s.Link, proto: s.Proto, inferred: inf})
		u[s.B.Node] = append(u[s.B.Node], adj{to: s.A.Node, port: s.B.Port, peerPort: s.A.Port, link: s.Link, proto: s.Proto, inferred: inf})
	}
	for k := range u {
		sort.Slice(u[k], func(i, j int) bool { return u[k][i].to+u[k][i].port < u[k][j].to+u[k][j].port })
	}
	return u
}

// step is one hop of an underlay path; proto and inferred describe the
// adjacency it leaves by.
type step struct {
	node, in, out, link, proto string
	inferred                   bool
}

// paths lists every shortest path (by hop count) between two Devices, up to
// maxPaths.
func (u underlayGraph) paths(a, b string) [][]step {
	dist := map[string]int{a: 0}
	queue := []string{a}
	for len(queue) > 0 {
		n := queue[0]
		queue = queue[1:]
		for _, e := range u[n] {
			if _, ok := dist[e.to]; !ok {
				dist[e.to] = dist[n] + 1
				queue = append(queue, e.to)
			}
		}
	}
	if _, ok := dist[b]; !ok {
		return nil
	}
	var out [][]step
	var walk func(n, in string, acc []step)
	walk = func(n, in string, acc []step) {
		if len(out) >= maxPaths {
			return
		}
		if n == b {
			out = append(out, append(append([]step{}, acc...), step{node: n, in: in}))
			return
		}
		for _, e := range u[n] {
			if dist[e.to] == dist[n]+1 && dist[e.to] <= dist[b] {
				walk(e.to, e.peerPort, append(acc, step{node: n, in: in, out: e.port, link: e.link, proto: e.proto, inferred: e.inferred}))
			}
		}
	}
	walk(a, "", nil)
	return out
}

// dci is the stretch between two border gateways: over their interconnect
// links to the unmanaged DCI router, and on to the other gateway.
func (g *Graph) dci(a, b *SegmentMember, vni int64, vx func(x, y string) []*Header) []*Hop {
	pa, xa, xpa, la := g.dciLink(a)
	pb, xb, xpb, lb := g.dciLink(b)
	if pa == "" || pb == "" {
		return nil
	}
	hs := vx(a.VTEP, b.VTEP)
	hops := []*Hop{{Node: a.Device, Out: pa, Link: la, Headers: hs}}
	if xa == xb {
		hops = append(hops, &Hop{Node: xa, In: xpa, Out: xpb, Link: lb, Role: "DCI (not managed)", Headers: hs,
			Action: fmt.Sprintf("routes the outer packet %s → %s between the sites", a.VTEP, b.VTEP)})
	} else {
		hops = append(hops, &Hop{Node: xa, In: xpa, Role: "DCI (not managed)", Headers: hs, Action: "routes the outer packet towards the other site"},
			&Hop{Node: xb, Out: xpb, Link: lb, Role: "DCI (not managed)", Headers: hs, Action: "routes the outer packet to the gateway"})
	}
	hops = append(hops, &Hop{Node: b.Device, In: pb})
	return hops
}

// dciLink is a border gateway's link to the DCI: an interconnect port linked
// to an unmanaged router.
func (g *Graph) dciLink(m *SegmentMember) (port, ext, extPort, link string) {
	var d *Device
	for _, x := range g.Devices {
		if x.ID == m.Device {
			d = x
		}
	}
	if d == nil || d.Overlay == nil || d.Overlay.BGW == nil {
		return
	}
	for _, l := range g.Links {
		for _, e := range [][2]Endpoint{{l.A, l.B}, {l.B, l.A}} {
			if e[0].Node == m.Device && contains(d.Overlay.BGW.Interconnect, e[0].Port) && strings.HasPrefix(e[1].Node, "ext:") {
				return e[0].Port, e[1].Node, e[1].Port, l.ID
			}
		}
	}
	return
}

func (g *Graph) dciPort(m *SegmentMember) string {
	p, _, _, _ := g.dciLink(m)
	return p
}

// bum: how broadcasts and unknown unicast (an ARP request) reach the other
// VTEPs of the segment in the domain.
func (g *Graph) bum(s *Segment, src *SegmentMember) *BUM {
	b := &BUM{}
	for _, m := range s.Members {
		if m.Device != src.Device && m.Domain == src.Domain && m.VTEP != "" {
			b.Receivers = append(b.Receivers, nodeShort(m.Device))
		}
	}
	if s.Group == "" {
		b.Mode = "ingress-replication"
		b.Text = fmt.Sprintf("an ARP request or other broadcast is copied by %s to each VTEP of the segment (%s), one unicast VXLAN packet each", nodeShort(src.Device), strings.Join(b.Receivers, ", "))
		return b
	}
	b.Mode, b.Group = "multicast", s.Group
	for _, d := range g.Devices {
		if d.Routing != nil && len(d.Routing.RP) > 0 && (d.Overlay != nil && d.Overlay.Domain == src.Domain || sameDomain(g, d.ID, src.Device)) {
			b.RP = append(b.RP, d.Name)
		}
	}
	b.Text = fmt.Sprintf("an ARP request or other broadcast is wrapped once with outer destination %s (the segment's multicast group); PIM delivers it through the rendezvous point%s to every VTEP that joined the group (%s)",
		s.Group, map[bool]string{true: " (" + strings.Join(b.RP, ", ") + ")", false: ""}[len(b.RP) > 0], strings.Join(b.Receivers, ", "))
	return b
}

// sameDomain: a device without a VTEP (a spine) is in the domain of the
// devices it has EVPN sessions with.
func sameDomain(g *Graph, dev, other string) bool {
	var dom string
	for _, d := range g.Devices {
		if d.ID == other && d.Overlay != nil {
			dom = d.Overlay.Domain
		}
	}
	for _, s := range g.Sessions {
		if s.Proto != "bgp" || !contains(s.Info, "L2VPN EVPN") {
			continue
		}
		for _, e := range [][2]string{{s.A.Node, s.B.Node}, {s.B.Node, s.A.Node}} {
			if e[0] == dev {
				for _, d := range g.Devices {
					if d.ID == e[1] && d.Overlay != nil && d.Overlay.Domain == dom {
						return true
					}
				}
			}
		}
	}
	return false
}
