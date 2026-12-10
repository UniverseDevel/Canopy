package topology

import (
	"fmt"
	"net/netip"
	"sort"
	"strings"
)

// The routing and overlay layers: what runs over the physical links. Like the
// rest of the graph, they come only from the operator's objects: the spec says
// what is intended, the status what the device reports.

// Session states.
const (
	SessionUp      = "up"      // every end that reports a state reports it up
	SessionDown    = "down"    // an end reports it, not up
	SessionMissing = "missing" // intended by both ends' config, not reported by either
	SessionPartial = "partial" // configured on one end only, the other end is a Device
	SessionUnknown = "unknown" // configured, no state reported
	// SessionInferred: IS-IS, whose objects report no adjacencies; both ends'
	// config is applied and the link is up, so it is most likely up.
	SessionInferred = "inferred"
)

// Session is a routing adjacency: a BGP session or an OSPF or IS-IS adjacency.
type Session struct {
	ID      string     `json:"id"`
	Proto   string     `json:"proto"` // bgp, ospf, isis
	A       SessionEnd `json:"a"`
	B       SessionEnd `json:"b"`
	State   string     `json:"state"`
	Detail  string     `json:"detail,omitempty"`
	Info    []string   `json:"info,omitempty"` // address families, area, iBGP/eBGP, ...
	Link    string     `json:"link,omitempty"` // OSPF, IS-IS: the physical link it runs over
	Sources []string   `json:"sources"`
}

// SessionEnd is one end of a session.
type SessionEnd struct {
	Node    string `json:"node"`              // Device or External ID
	Res     string `json:"res,omitempty"`     // BGPPeer, OSPF or ISIS object on this end
	Address string `json:"address,omitempty"` // local address
	Port    string `json:"port,omitempty"`    // OSPF, IS-IS: the interface
	ASN     int64  `json:"asn,omitempty"`
	State   string `json:"state,omitempty"` // as this end reports it (Established, Full, ...)
	Role    string `json:"role,omitempty"`  // "route reflector" when this end reflects to the other
}

// Routing is a Device's routing summary.
type Routing struct {
	ASN       int64    `json:"asn,omitempty"`
	RouterID  string   `json:"routerId,omitempty"`
	BGP       string   `json:"bgp,omitempty"`  // BGP object
	RR        bool     `json:"rr,omitempty"`   // a route reflector for some peer
	OSPF      []string `json:"ospf,omitempty"` // instance names
	ISIS      []string `json:"isis,omitempty"`
	PIM       bool     `json:"pim,omitempty"`
	RP        []string `json:"rp,omitempty"`        // rendezvous points it holds (an address on one of its interfaces)
	RPTargets []string `json:"rpTargets,omitempty"` // rendezvous points it is configured with
}

// Overlay is a Device's overlay summary.
type Overlay struct {
	VTEP             string `json:"vtep,omitempty"`   // the NVE source address
	Source           string `json:"source,omitempty"` // the NVE source interface
	NVE              string `json:"nve,omitempty"`    // NVE object
	HostReachability string `json:"hostReachability,omitempty"`
	L2Group          string `json:"l2Group,omitempty"`
	Ready            string `json:"ready,omitempty"`
	BGW              *BGW   `json:"bgw,omitempty"`
	// Domain names the EVPN domain: the devices joined by BGP sessions that
	// carry L2VPN EVPN (named after its first device).
	Domain string `json:"domain,omitempty"`
}

// BGW is a border gateway (EVPN multi-site).
type BGW struct {
	Res          string   `json:"res"`
	MultisiteID  int64    `json:"multisiteId,omitempty"`
	Source       string   `json:"source,omitempty"`
	Interconnect []string `json:"interconnect,omitempty"` // DCI ports
	FabricPeers  []string `json:"fabricPeers,omitempty"`  // BGPPeer objects towards other sites
	Ready        string   `json:"ready"`
}

// Switchport is an Interface's layer-2 settings.
type Switchport struct {
	Mode         string  `json:"mode,omitempty"` // Access, Trunk
	AccessVLAN   int64   `json:"accessVlan,omitempty"`
	NativeVLAN   int64   `json:"nativeVlan,omitempty"`
	AllowedVLANs []int64 `json:"allowedVlans,omitempty"`
	AllVLANs     bool    `json:"allVlans,omitempty"` // a trunk with no allowed list
}

// Segment is an overlay segment: one VNI across the devices that carry it.
type Segment struct {
	ID      string           `json:"id"` // "vni:<n>"
	VNI     int64            `json:"vni"`
	Type    string           `json:"type"`            // L2 (bridged), L3 (routed VRF)
	Group   string           `json:"group,omitempty"` // BUM multicast group; empty: ingress replication
	VRF     string           `json:"vrf,omitempty"`
	Members []*SegmentMember `json:"members"`
	// Domains are the EVPN domains its members are in. Tunnels run between
	// members of one domain; across domains only between border gateways.
	Domains []string  `json:"domains"`
	Tunnels []*Tunnel `json:"tunnels"`
	Detail  string    `json:"detail,omitempty"`
}

// Tunnel is a VXLAN tunnel the segment uses between two VTEPs.
type Tunnel struct {
	A     string `json:"a"` // Device IDs, A < B
	B     string `json:"b"`
	Kind  string `json:"kind"`  // fabric (within a domain), multisite (between border gateways)
	Ready bool   `json:"ready"` // both ends' VNI config ready
}

// evpnDomains groups Devices joined by BGP sessions carrying L2VPN EVPN:
// devices that exchange EVPN routes and so can build tunnels to each other.
// Sessions a border gateway marks as fabric-external join sites, not domains,
// so they are left out. Each domain is named after its first device.
func (b *builder) evpnDomains() map[string]string {
	external := map[string]bool{}
	for _, d := range b.devices {
		if d.Overlay != nil && d.Overlay.BGW != nil {
			for _, p := range d.Overlay.BGW.FabricPeers {
				external[p] = true
			}
		}
	}
	parent := map[string]string{}
	var find func(string) string
	find = func(x string) string {
		if p, ok := parent[x]; ok && p != x {
			r := find(p)
			parent[x] = r
			return r
		}
		parent[x] = x
		return x
	}
	for _, s := range b.sessions {
		if s.Proto != "bgp" || !contains(s.Info, "L2VPN EVPN") || external[s.A.Res] || external[s.B.Res] {
			continue
		}
		if b.devices[s.A.Node] == nil || b.devices[s.B.Node] == nil {
			continue
		}
		ra, rb := find(s.A.Node), find(s.B.Node)
		if ra != rb {
			parent[ra] = rb
		}
	}
	name := map[string]string{} // root -> first device name
	for id := range parent {
		r := find(id)
		if n := nodeShort(id); name[r] == "" || n < name[r] {
			name[r] = n
		}
	}
	out := map[string]string{}
	for id := range parent {
		out[id] = name[find(id)]
	}
	return out
}

// SegmentMember is one device's part of a segment.
type SegmentMember struct {
	Device string   `json:"device"`
	VLAN   int64    `json:"vlan,omitempty"`
	Res    []string `json:"res"`             // EVPNInstance, VLAN, VRF objects
	VTEP   string   `json:"vtep,omitempty"`  // the device's VTEP address
	Ports  []string `json:"ports,omitempty"` // ports carrying the VLAN
	Domain string   `json:"domain,omitempty"`
	BGW    bool     `json:"bgw,omitempty"`
	Ready  string   `json:"ready"`
	Reason string   `json:"reason,omitempty"`
	Detail string   `json:"detail,omitempty"`
}

type addrAt struct {
	dev    *Device
	port   *Port
	prefix netip.Prefix
}

// layers builds the routing and overlay layers once the devices, ports and
// links are known.
func (b *builder) layers() {
	b.addrs = map[netip.Addr]*addrAt{}
	for _, at := range b.ifaces {
		for _, a := range at.port.Iface.IPv4 {
			if p, err := netip.ParsePrefix(a); err == nil {
				b.addrs[p.Addr()] = &addrAt{dev: at.dev, port: at.port, prefix: p}
			}
		}
	}
	b.sessions = map[string]*Session{}
	b.switchports()
	b.routing()
	b.bgpSessions()
	b.ospfSessions()
	b.isisSessions()
	b.overlay()
	b.segments()
	for _, s := range b.sessions {
		judgeSession(s)
		b.g.Sessions = append(b.g.Sessions, s)
	}
	sort.Slice(b.g.Sessions, func(i, j int) bool { return b.g.Sessions[i].ID < b.g.Sessions[j].ID })
	for _, at := range b.ifaces {
		sort.Strings(at.port.Iface.Protocols)
	}
}

func (b *builder) objs(kind string) []*Resource {
	var out []*Resource
	for _, r := range b.g.Resources {
		if r.Kind == kind && b.devices[r.Device] != nil {
			out = append(out, r)
		}
	}
	return out
}

// ifaceByName finds a Device's Interface object by object name.
func (b *builder) ifaceByName(ns, name string) *ifaceAt {
	return b.ifaces[ResourceID("Interface", ns, name)]
}

func (b *builder) protocol(ns, iface, text string) {
	if at := b.ifaceByName(ns, iface); at != nil && !contains(at.port.Iface.Protocols, text) {
		at.port.Iface.Protocols = append(at.port.Iface.Protocols, text)
	}
}

func (b *builder) ifaceAddr(ns, iface string) string {
	if at := b.ifaceByName(ns, iface); at != nil && len(at.port.Iface.IPv4) > 0 {
		return strings.SplitN(at.port.Iface.IPv4[0], "/", 2)[0]
	}
	return ""
}

func routingOf(d *Device) *Routing {
	if d.Routing == nil {
		d.Routing = &Routing{}
	}
	return d.Routing
}

func overlayOf(d *Device) *Overlay {
	if d.Overlay == nil {
		d.Overlay = &Overlay{}
	}
	return d.Overlay
}

func (b *builder) switchports() {
	for _, at := range b.ifaces {
		sp, ok := get(at.obj.Spec, "switchport").(map[string]any)
		if !ok {
			continue
		}
		s := &Switchport{Mode: str(sp, "mode")}
		s.AccessVLAN, _ = toInt(sp["accessVlan"])
		s.NativeVLAN, _ = toInt(sp["nativeVlan"])
		for _, v := range list(sp, "allowedVlans") {
			if n, ok := toInt(v); ok {
				s.AllowedVLANs = append(s.AllowedVLANs, n)
			}
		}
		s.AllVLANs = s.Mode == "Trunk" && len(s.AllowedVLANs) == 0
		at.port.Iface.Switchport = s
		switch {
		case s.Mode == "Access":
			at.port.Iface.Protocols = append(at.port.Iface.Protocols, fmt.Sprintf("access VLAN %d", s.AccessVLAN))
		case s.AllVLANs:
			at.port.Iface.Protocols = append(at.port.Iface.Protocols, "trunk, all VLANs")
		default:
			at.port.Iface.Protocols = append(at.port.Iface.Protocols, "trunk VLANs "+joinInts(s.AllowedVLANs))
		}
	}
}

// carries reports whether a switchport carries a VLAN.
func (s *Switchport) carries(vlan int64) bool {
	if s == nil {
		return false
	}
	if s.Mode == "Access" {
		return s.AccessVLAN == vlan
	}
	if s.AllVLANs || s.NativeVLAN == vlan {
		return true
	}
	for _, v := range s.AllowedVLANs {
		if v == vlan {
			return true
		}
	}
	return false
}

// routing fills each Device's routing summary and marks the ports each
// protocol runs on.
func (b *builder) routing() {
	for _, r := range b.objs("BGP") {
		ro := routingOf(b.devices[r.Device])
		ro.ASN, _ = toInt(get(r.Spec, "asNumber"))
		ro.RouterID = firstNonEmpty(ro.RouterID, str(r.Spec, "routerId"))
		ro.BGP = r.ID
	}
	for _, r := range b.objs("OSPF") {
		ro := routingOf(b.devices[r.Device])
		inst := firstNonEmpty(str(r.Spec, "instance"), r.Name)
		ro.OSPF = append(ro.OSPF, inst)
		ro.RouterID = firstNonEmpty(ro.RouterID, str(r.Spec, "routerId"))
		for _, x := range list(r.Spec, "interfaceRefs") {
			m, _ := x.(map[string]any)
			t := fmt.Sprintf("OSPF %s area %s", inst, firstNonEmpty(str(m, "area"), "?"))
			if p, _ := m["passive"].(bool); p {
				t += ", passive"
			}
			b.protocol(r.Namespace, str(m, "name"), t)
		}
	}
	for _, r := range b.objs("ISIS") {
		ro := routingOf(b.devices[r.Device])
		ro.ISIS = append(ro.ISIS, firstNonEmpty(str(r.Spec, "instance"), r.Name))
		for _, x := range list(r.Spec, "interfaceRefs") {
			m, _ := x.(map[string]any)
			b.protocol(r.Namespace, str(m, "name"), "IS-IS "+firstNonEmpty(str(r.Spec, "instance"), r.Name))
		}
	}
	for _, r := range b.objs("PIM") {
		d := b.devices[r.Device]
		ro := routingOf(d)
		ro.PIM = true
		for _, x := range list(r.Spec, "interfaceRefs") {
			m, _ := x.(map[string]any)
			b.protocol(r.Namespace, str(m, "name"), "PIM "+strings.ToLower(firstNonEmpty(str(m, "mode"), "sparse")))
		}
		for _, x := range list(r.Spec, "rendezvousPoints") {
			m, _ := x.(map[string]any)
			a := str(m, "address")
			if a == "" || contains(ro.RPTargets, a) {
				continue
			}
			ro.RPTargets = append(ro.RPTargets, a)
		}
	}
	// a device holds an RP when one of its interfaces has the RP's address
	for _, d := range b.devices {
		if d.Routing == nil {
			continue
		}
		for _, a := range d.Routing.RPTargets {
			ip, err := netip.ParseAddr(a)
			if err != nil {
				continue
			}
			for _, p := range append(append([]*Port{}, d.Ports...), d.Logical...) {
				if p.Iface == nil {
					continue
				}
				for _, x := range p.Iface.IPv4 {
					if pf, err := netip.ParsePrefix(x); err == nil && pf.Addr() == ip && !contains(d.Routing.RP, a) {
						d.Routing.RP = append(d.Routing.RP, a)
						b.protocol(d.Namespace, p.Iface.Name, "PIM rendezvous point "+a)
					}
				}
			}
		}
	}
}

// bgpSessions pairs BGPPeer objects into sessions: each peer's address is
// another Device's interface address (its other end), an address behind one
// of the local ports (an unmanaged neighbor), or unknown.
func (b *builder) bgpSessions() {
	for _, r := range b.objs("BGPPeer") {
		d := b.devices[r.Device]
		local := SessionEnd{Node: d.ID, Res: r.ID, State: str(r.Status, "sessionState")}
		local.Address = b.ifaceAddr(r.Namespace, str(r.Spec, "localAddress", "interfaceRef", "name"))
		if src := str(r.Spec, "localAddress", "interfaceRef", "name"); src != "" {
			b.protocol(r.Namespace, src, "BGP source")
		}
		if bgp := b.res[ResourceID("BGP", r.Namespace, str(r.Spec, "bgpRef", "name"))]; bgp != nil {
			local.ASN, _ = toInt(get(bgp.Spec, "asNumber"))
		} else if d.Routing != nil {
			local.ASN = d.Routing.ASN
		}
		peerAddr := str(r.Spec, "address")
		peerASN, _ := toInt(get(r.Spec, "asNumber"))
		remote := SessionEnd{Address: peerAddr, ASN: peerASN}
		if ip, err := netip.ParseAddr(peerAddr); err == nil {
			if at := b.addrs[ip]; at != nil {
				remote.Node = at.dev.ID
			} else if ext := b.behind(d, ip); ext != "" {
				remote.Node = ext
			}
		}
		if remote.Node == "" {
			remote.Node = b.external(firstNonEmpty(peerAddr, "unknown peer"), "", "").ID
		}
		if c, _ := get(r.Spec, "addressFamilies", "l2vpnEvpn", "routeReflectorClient").(bool); c {
			local.Role = "route reflector"
			routingOf(d).RR = true
		}
		if c, _ := get(r.Spec, "addressFamilies", "ipv4Unicast", "routeReflectorClient").(bool); c {
			local.Role = "route reflector"
			routingOf(d).RR = true
		}
		var info []string
		for _, af := range []struct{ key, text string }{{"ipv4Unicast", "IPv4 unicast"}, {"ipv6Unicast", "IPv6 unicast"}, {"l2vpnEvpn", "L2VPN EVPN"}} {
			if on, _ := get(r.Spec, "addressFamilies", af.key, "enabled").(bool); on {
				info = append(info, af.text)
			}
		}
		key := sessionKey("bgp", local.Node+"@"+local.Address, remote.Node+"@"+remote.Address)
		s := b.sessions[key]
		if s == nil {
			s = &Session{ID: key, Proto: "bgp", A: local, B: remote, Sources: []string{}}
			b.sessions[key] = s
		} else {
			// the other end's object: fill in its side
			end := &s.A
			if s.B.Node == local.Node {
				end = &s.B
			}
			*end = mergeEnd(*end, local)
		}
		for _, x := range info {
			if !contains(s.Info, x) {
				s.Info = append(s.Info, x)
			}
		}
		s.Sources = append(s.Sources, fmt.Sprintf("BGPPeer %s on %s: %s AS %d", r.Name, d.Name, peerAddr, peerASN))
	}
	for _, s := range b.sessions {
		if s.Proto != "bgp" {
			continue
		}
		kind := "iBGP"
		if s.A.ASN != 0 && s.B.ASN != 0 && s.A.ASN != s.B.ASN {
			kind = "eBGP"
		}
		s.Info = append([]string{kind}, s.Info...)
	}
}

// behind finds an unmanaged neighbor reached through a port whose subnet holds
// the address: the external node at the other end of that port's link.
func (b *builder) behind(d *Device, ip netip.Addr) string {
	for _, a := range b.addrs {
		if a.dev != d || !a.prefix.Contains(ip) || a.prefix.Bits() == 32 {
			continue
		}
		for _, l := range b.links {
			for _, e := range [][2]Endpoint{{l.A, l.B}, {l.B, l.A}} {
				if e[0].Node == d.ID && PortKey(e[0].Port) == PortKey(a.port.Name) && strings.HasPrefix(e[1].Node, "ext:") {
					return e[1].Node
				}
			}
		}
	}
	return ""
}

// farExternal is the unmanaged node at the other end of a port's link, if the
// port has one.
func (b *builder) farExternal(local Endpoint) (Endpoint, bool) {
	for _, l := range b.links {
		for _, e := range [][2]Endpoint{{l.A, l.B}, {l.B, l.A}} {
			if e[0].Node == local.Node && PortKey(e[0].Port) == PortKey(local.Port) && strings.HasPrefix(e[1].Node, "ext:") {
				return Endpoint{Node: e[1].Node, Port: e[1].Port}, true
			}
		}
	}
	return Endpoint{}, false
}

func mergeEnd(have, add SessionEnd) SessionEnd {
	if have.Res == "" {
		have.Res = add.Res
	}
	if have.State == "" {
		have.State = add.State
	}
	if have.Address == "" {
		have.Address = add.Address
	}
	if have.ASN == 0 {
		have.ASN = add.ASN
	}
	if have.Role == "" {
		have.Role = add.Role
	}
	if have.Port == "" {
		have.Port = add.Port
	}
	return have
}

func sessionKey(proto, x, y string) string {
	if y < x {
		x, y = y, x
	}
	return proto + ":" + x + "--" + y
}

// ospfSessions makes OSPF adjacencies: intended where both ends of a physical
// link run OSPF (not passive) in the same area, observed from the neighbors
// the operator reports.
func (b *builder) ospfSessions() {
	type ospfPort struct {
		res, inst, area string
		passive         bool
	}
	ports := map[string]ospfPort{} // Interface ID -> its OSPF settings
	for _, r := range b.objs("OSPF") {
		inst := firstNonEmpty(str(r.Spec, "instance"), r.Name)
		for _, x := range list(r.Spec, "interfaceRefs") {
			m, _ := x.(map[string]any)
			p, _ := m["passive"].(bool)
			ports[ResourceID("Interface", r.Namespace, str(m, "name"))] = ospfPort{res: r.ID, inst: inst, area: str(m, "area"), passive: p}
		}
	}
	key := func(x, y Endpoint) string {
		return sessionKey("ospf", x.Node+"|"+PortKey(x.Port), y.Node+"|"+PortKey(y.Port))
	}
	// intended
	for _, l := range b.links {
		pa, oka := ports[l.A.Iface]
		pb, okb := ports[l.B.Iface]
		if !oka || !okb || pa.passive || pb.passive {
			continue
		}
		s := &Session{ID: key(l.A, l.B), Proto: "ospf", Link: l.ID, Sources: []string{},
			A: SessionEnd{Node: l.A.Node, Port: l.A.Port, Res: pa.res, Address: b.portAddr(l.A)},
			B: SessionEnd{Node: l.B.Node, Port: l.B.Port, Res: pb.res, Address: b.portAddr(l.B)}}
		s.Info = []string{"instance " + pa.inst, "area " + pa.area}
		if pa.area != pb.area {
			s.Detail = fmt.Sprintf("areas differ: %s and %s", pa.area, pb.area)
		}
		s.Sources = append(s.Sources, fmt.Sprintf("OSPF on both ends of link %s %s — %s %s", nodeShort(l.A.Node), l.A.Port, nodeShort(l.B.Node), l.B.Port))
		b.sessions[s.ID] = s
	}
	// observed
	for _, r := range b.objs("OSPF") {
		d := b.devices[r.Device]
		for _, x := range list(r.Status, "neighbors") {
			m, _ := x.(map[string]any)
			at := b.ifaceByName(r.Namespace, str(m, "interfaceRef", "name"))
			if at == nil {
				continue
			}
			local := Endpoint{Node: d.ID, Port: at.port.Name}
			var remote Endpoint
			if ip, err := netip.ParseAddr(str(m, "address")); err == nil && b.addrs[ip] != nil {
				remote = Endpoint{Node: b.addrs[ip].dev.ID, Port: b.addrs[ip].port.Name}
			} else if far, ok := b.farExternal(local); ok {
				// the unmanaged router the cabling (LLDP, labels) already names
				remote = far
			} else {
				remote = Endpoint{Node: b.external(firstNonEmpty(str(m, "routerId"), str(m, "address")), "", "").ID, Port: str(m, "address")}
			}
			k := key(local, remote)
			s := b.sessions[k]
			if s == nil {
				s = &Session{ID: k, Proto: "ospf", Sources: []string{},
					A: SessionEnd{Node: local.Node, Port: local.Port, Res: r.ID, Address: b.portAddr(local)},
					B: SessionEnd{Node: remote.Node, Port: remote.Port, Address: str(m, "address")}}
				s.Info = []string{"instance " + firstNonEmpty(str(r.Spec, "instance"), r.Name)}
				s.Detail = "not intended: the ports aren't both in OSPF (not passive)"
				for _, l := range b.links {
					if (l.A.Node == local.Node && PortKey(l.A.Port) == PortKey(local.Port)) || (l.B.Node == local.Node && PortKey(l.B.Port) == PortKey(local.Port)) {
						s.Link = l.ID
					}
				}
				b.sessions[k] = s
			}
			end := &s.A
			if s.A.Node != local.Node || PortKey(s.A.Port) != PortKey(local.Port) {
				end = &s.B
			}
			end.State = str(m, "adjacencyState")
			end.Res = firstNonEmpty(end.Res, r.ID)
			s.Sources = append(s.Sources, fmt.Sprintf("OSPF neighbor on %s %s: %s (router %s) %s", d.Name, at.port.Name, str(m, "address"), str(m, "routerId"), str(m, "adjacencyState")))
		}
	}
}

// isisSessions makes IS-IS adjacencies where both ends of a physical link are
// in IS-IS. The operator reports no IS-IS neighbors, so the state can only be
// inferred: both ports up, the cabling not wrong, and either both IS-IS
// objects ready or an established BGP session between the two devices'
// IS-IS loopbacks (which only comes up over a working underlay: an IS-IS
// object whose latest config fails to apply leaves the earlier one running).
func (b *builder) isisSessions() {
	type isisPort struct {
		res, inst, level, net string
		ready                 bool
		why                   string // why it isn't ready
	}
	ports := map[string]isisPort{} // Interface ID -> its IS-IS settings
	for _, r := range b.objs("ISIS") {
		p := isisPort{res: r.ID, inst: firstNonEmpty(str(r.Spec, "instance"), r.Name), level: str(r.Spec, "type"),
			net: str(r.Spec, "networkEntityTitle"), ready: r.Ready == "True", why: notReady(r)}
		for _, x := range list(r.Spec, "interfaceRefs") {
			m, _ := x.(map[string]any)
			ports[ResourceID("Interface", r.Namespace, str(m, "name"))] = p
		}
	}
	for _, l := range b.links {
		pa, oka := ports[l.A.Iface]
		pb, okb := ports[l.B.Iface]
		if !oka || !okb {
			continue
		}
		s := &Session{ID: sessionKey("isis", l.A.Node+"|"+PortKey(l.A.Port), l.B.Node+"|"+PortKey(l.B.Port)), Proto: "isis", Link: l.ID,
			A:       SessionEnd{Node: l.A.Node, Port: l.A.Port, Res: pa.res, Address: b.portAddr(l.A)},
			B:       SessionEnd{Node: l.B.Node, Port: l.B.Port, Res: pb.res, Address: b.portAddr(l.B)},
			Sources: []string{fmt.Sprintf("IS-IS on both ends of link %s %s — %s %s", nodeShort(l.A.Node), l.A.Port, nodeShort(l.B.Node), l.B.Port)}}
		s.Info = []string{"instance " + pa.inst}
		if pa.level == pb.level {
			s.Info = append(s.Info, pa.level)
		} else {
			s.Info = append(s.Info, pa.level+" / "+pb.level)
		}
		if pa.net != "" || pb.net != "" {
			s.Info = append(s.Info, "NET "+firstNonEmpty(pa.net, "?")+" / "+firstNonEmpty(pb.net, "?"))
		}
		var why []string
		unready := 0
		if reason := isisLevels(pa.level, pa.net, pb.level, pb.net); reason != "" {
			s.State, s.Detail = SessionMissing, reason
		} else {
			for _, x := range []struct {
				node string
				p    isisPort
				e    Endpoint
			}{{l.A.Node, pa, l.A}, {l.B.Node, pb, l.B}} {
				if !x.p.ready {
					why = append(why, fmt.Sprintf("IS-IS on %s isn't ready%s", nodeShort(x.node), x.p.why))
					unready++
				}
				if at := b.ifaces[x.e.Iface]; at == nil || at.port.Iface.Operational != "True" {
					why = append(why, fmt.Sprintf("%s %s isn't up", nodeShort(x.node), x.e.Port))
				}
			}
			if len(why) == 2 && unready == 2 && pa.why == pb.why {
				// the same failure on both ends: say it once
				why = []string{fmt.Sprintf("IS-IS on %s and %s isn't ready%s", nodeShort(l.A.Node), nodeShort(l.B.Node), pa.why)}
				unready = 1
			}
			if l.State == LinkMismatch {
				why = append(why, "LLDP sees a different neighbor on the link")
			}
			inISIS := func(id string) bool { _, ok := ports[id]; return ok }
			switch {
			case len(why) == 0:
				s.State = SessionInferred
				s.Detail = "the operator reports no IS-IS adjacencies: inferred from IS-IS ready on both ends and the link up"
			case unready == len(why) && b.loopbackBGPUp(l.A.Node, l.B.Node, inISIS):
				s.State = SessionInferred
				s.Detail = strings.Join(why, "; ") + "; but BGP between the two devices' IS-IS loopbacks is established, so the underlay between them works (the device keeps its earlier IS-IS config)"
			default:
				s.State, s.Detail = SessionUnknown, strings.Join(why, "; ")
			}
		}
		b.sessions[s.ID] = s
	}
}

// notReady says briefly why an object isn't ready: its failing condition.
func notReady(r *Resource) string {
	if r.Ready == "True" {
		return ""
	}
	for _, c := range r.Conditions {
		if c.Type != "Ready" && c.Type != "Paused" && c.Status == "False" {
			msg := c.Message
			if r := []rune(msg); len(r) > 160 {
				msg = string(r[:160]) + "…"
			}
			return fmt.Sprintf(" (%s %s: %s)", c.Type, c.Reason, msg)
		}
	}
	return ""
}

// loopbackBGPUp reports whether two Devices have an established BGP session
// between addresses on interfaces in IS-IS (their loopbacks).
func (b *builder) loopbackBGPUp(x, y string, inISIS func(ifaceID string) bool) bool {
	on := func(addr string) bool {
		ip, err := netip.ParseAddr(addr)
		if err != nil || b.addrs[ip] == nil || b.addrs[ip].port.Iface == nil {
			return false
		}
		return inISIS(b.addrs[ip].port.Iface.ID)
	}
	for _, s := range b.sessions {
		if s.Proto != "bgp" || !(s.A.Node == x && s.B.Node == y || s.A.Node == y && s.B.Node == x) {
			continue
		}
		established, other := false, false
		for _, e := range []SessionEnd{s.A, s.B} {
			switch e.State {
			case "Established":
				established = true
			case "":
			default:
				other = true
			}
		}
		if established && !other && on(s.A.Address) && on(s.B.Address) {
			return true
		}
	}
	return false
}

// isisLevels says why two IS-IS ends can't form an adjacency, or "".
// Level 2 needs both ends in level 2; level 1 also needs the same area.
func isisLevels(la, neta, lb, netb string) string {
	has := func(level, want string) bool { return level == "" || level == "Level1-2" || level == want }
	if has(la, "Level2") && has(lb, "Level2") {
		return ""
	}
	if has(la, "Level1") && has(lb, "Level1") {
		if aa, ab := isisArea(neta), isisArea(netb); aa != "" && ab != "" && aa != ab {
			return fmt.Sprintf("level 1 only, in different areas (%s and %s)", aa, ab)
		}
		return ""
	}
	return fmt.Sprintf("levels don't match (%s and %s)", la, lb)
}

// isisArea is the area of a NET: all but the system ID (3 groups) and the selector.
func isisArea(net string) string {
	parts := strings.Split(net, ".")
	if len(parts) < 5 {
		return ""
	}
	return strings.Join(parts[:len(parts)-4], ".")
}

func (b *builder) portAddr(e Endpoint) string {
	if at := b.ifaces[e.Iface]; at != nil && len(at.port.Iface.IPv4) > 0 {
		return strings.SplitN(at.port.Iface.IPv4[0], "/", 2)[0]
	}
	return ""
}

func nodeShort(id string) string {
	if strings.HasPrefix(id, "ext:") {
		return id[4:]
	}
	if _, n, ok := strings.Cut(id, "/"); ok {
		return n
	}
	return id
}

// judgeSession sets a session's state from its ends.
func judgeSession(s *Session) {
	if s.Proto == "isis" {
		return // judged from config and health when it was made
	}
	up := map[string]bool{"Established": true, "Full": true, "Up": true}
	reported, allUp := 0, true
	for _, e := range []SessionEnd{s.A, s.B} {
		if e.State == "" {
			continue
		}
		reported++
		if !up[e.State] {
			allUp = false
		}
	}
	managed := func(e SessionEnd) bool { return !strings.HasPrefix(e.Node, "ext:") }
	switch {
	case reported > 0 && !allUp:
		s.State = SessionDown
	case s.Proto == "bgp" && managed(s.A) && managed(s.B) && (s.A.Res == "" || s.B.Res == ""):
		s.State = SessionPartial
		if s.Detail == "" {
			by, other := s.A.Node, s.B.Node
			if s.A.Res == "" {
				by, other = other, by
			}
			s.Detail = fmt.Sprintf("only %s configures this session; %s has no BGPPeer for it", nodeShort(by), nodeShort(other))
		}
	case reported > 0:
		s.State = SessionUp
	case s.Proto == "ospf":
		s.State = SessionMissing
		if s.Detail == "" {
			s.Detail = "intended (OSPF on both ends of the link), but neither end reports the adjacency"
		}
	default:
		s.State = SessionUnknown
		if s.Detail == "" {
			s.Detail = "no session state reported"
		}
	}
}

// overlay fills each Device's VTEP and border gateway summary.
func (b *builder) overlay() {
	for _, r := range b.objs("NetworkVirtualizationEdge") {
		d := b.devices[r.Device]
		o := overlayOf(d)
		o.NVE = r.ID
		o.Ready = r.Ready
		o.HostReachability = str(r.Spec, "hostReachability")
		o.L2Group = str(r.Spec, "multicastGroups", "l2")
		if src := str(r.Spec, "sourceInterfaceRef", "name"); src != "" {
			o.VTEP = b.ifaceAddr(r.Namespace, src)
			if at := b.ifaceByName(r.Namespace, src); at != nil {
				o.Source = at.port.Name
			}
			b.protocol(r.Namespace, src, "VTEP source (NVE)")
		}
	}
	for _, r := range b.objs("BorderGateway") {
		d := b.devices[r.Device]
		g := &BGW{Res: r.ID, Ready: r.Ready}
		g.MultisiteID, _ = toInt(get(r.Spec, "multisiteId"))
		if src := str(r.Spec, "sourceInterfaceRef", "name"); src != "" {
			if at := b.ifaceByName(r.Namespace, src); at != nil {
				g.Source = at.port.Name
			}
			b.protocol(r.Namespace, src, "BGW multi-site source")
		}
		for _, x := range list(r.Spec, "interconnectInterfaceRefs") {
			m, _ := x.(map[string]any)
			if at := b.ifaceByName(r.Namespace, str(m, "name")); at != nil {
				g.Interconnect = append(g.Interconnect, at.port.Name)
			}
			b.protocol(r.Namespace, str(m, "name"), "BGW DCI interconnect")
		}
		for _, x := range list(r.Spec, "bgpPeerRefs") {
			m, _ := x.(map[string]any)
			if str(m, "peerType") == "FabricExternal" {
				g.FabricPeers = append(g.FabricPeers, ResourceID("BGPPeer", r.Namespace, str(m, "name")))
			}
		}
		overlayOf(d).BGW = g
	}
}

// segments groups EVPN instances and VRFs with a VNI into segments, one per VNI.
func (b *builder) segments() {
	segs := map[int64]*Segment{}
	seg := func(vni int64, typ string) *Segment {
		s := segs[vni]
		if s == nil {
			s = &Segment{ID: fmt.Sprintf("vni:%d", vni), VNI: vni, Type: typ, Members: []*SegmentMember{}}
			segs[vni] = s
		}
		return s
	}
	for _, r := range b.objs("EVPNInstance") {
		vni, ok := toInt(get(r.Spec, "vni"))
		if !ok {
			continue
		}
		d := b.devices[r.Device]
		s := seg(vni, "L2")
		if t := str(r.Spec, "type"); t == "Routed" {
			s.Type = "L3"
		}
		s.Group = firstNonEmpty(s.Group, str(r.Spec, "multicastGroupAddress"))
		m := &SegmentMember{Device: d.ID, Res: []string{r.ID}}
		ready := []*Resource{r}
		if v := b.res[ResourceID("VLAN", r.Namespace, str(r.Spec, "vlanRef", "name"))]; v != nil {
			m.VLAN, _ = toInt(get(v.Spec, "id"))
			m.Res = append(m.Res, v.ID)
			ready = append(ready, v)
		}
		if d.Overlay != nil {
			m.VTEP = d.Overlay.VTEP
			if nve := b.res[d.Overlay.NVE]; nve != nil {
				ready = append(ready, nve)
			}
		} else {
			m.Detail = "no NVE (VTEP) on this device"
		}
		if m.VLAN != 0 {
			for _, at := range b.ifaces {
				if at.dev == d && at.port.Iface.Switchport.carries(m.VLAN) {
					m.Ports = append(m.Ports, at.port.Name)
				}
			}
			sort.Strings(m.Ports)
			if len(m.Ports) == 0 && m.Detail == "" {
				m.Detail = fmt.Sprintf("no port carries VLAN %d here: the device takes part in the VNI but has no local member (a VLAN with no member stays down)", m.VLAN)
			}
		}
		m.Ready = "True"
		for _, x := range ready {
			if x.Ready != "True" {
				m.Ready, m.Reason = x.Ready, x.Kind+": "+firstNonEmpty(x.Message, x.Reason)
				break
			}
		}
		s.Members = append(s.Members, m)
	}
	for _, r := range b.objs("VRF") {
		vni, ok := toInt(get(r.Spec, "vni"))
		if !ok || vni == 0 {
			continue
		}
		d := b.devices[r.Device]
		s := seg(vni, "L3")
		s.VRF = firstNonEmpty(s.VRF, str(r.Spec, "name"), r.Name)
		m := &SegmentMember{Device: d.ID, Res: []string{r.ID}, Ready: r.Ready}
		if r.Ready != "True" {
			m.Reason = "VRF: " + firstNonEmpty(r.Message, r.Reason)
		}
		if d.Overlay != nil {
			m.VTEP = d.Overlay.VTEP
		}
		s.Members = append(s.Members, m)
	}
	domains := b.evpnDomains()
	for _, d := range b.devices {
		if d.Overlay != nil {
			d.Overlay.Domain = domains[d.ID]
		}
	}
	for _, s := range segs {
		sort.Slice(s.Members, func(i, j int) bool { return s.Members[i].Device < s.Members[j].Device })
		s.Domains, s.Tunnels = []string{}, []*Tunnel{}
		withBGW := map[string]bool{}
		for _, m := range s.Members {
			m.Domain = domains[m.Device]
			d := b.devices[m.Device]
			m.BGW = d.Overlay != nil && d.Overlay.BGW != nil
			if m.Domain != "" && !contains(s.Domains, m.Domain) {
				s.Domains = append(s.Domains, m.Domain)
			}
			if m.BGW {
				withBGW[m.Domain] = true
			}
		}
		sort.Strings(s.Domains)
		for i, x := range s.Members {
			for _, y := range s.Members[i+1:] {
				if x.VTEP == "" || y.VTEP == "" {
					continue
				}
				t := &Tunnel{A: x.Device, B: y.Device, Ready: x.Ready == "True" && y.Ready == "True"}
				switch {
				case x.Domain != "" && x.Domain == y.Domain:
					t.Kind = "fabric"
				case x.BGW && y.BGW:
					t.Kind = "multisite"
				default:
					continue
				}
				s.Tunnels = append(s.Tunnels, t)
			}
		}
		if len(s.Domains) > 1 {
			var alone []string
			for _, dm := range s.Domains {
				if !withBGW[dm] {
					alone = append(alone, dm)
				}
			}
			if len(alone) > 0 {
				s.Detail = fmt.Sprintf("VNI %d is in %d EVPN domains (%s); %s no border gateway carrying it, so hosts there reach only their own domain",
					s.VNI, len(s.Domains), strings.Join(s.Domains, ", "), map[bool]string{true: "one has", false: "they have"}[len(alone) == 1])
			}
		}
		b.g.Segments = append(b.g.Segments, s)
	}
	sort.Slice(b.g.Segments, func(i, j int) bool { return b.g.Segments[i].VNI < b.g.Segments[j].VNI })
}

func joinInts(xs []int64) string {
	s := make([]string, len(xs))
	for i, x := range xs {
		s[i] = fmt.Sprint(x)
	}
	return strings.Join(s, ",")
}
