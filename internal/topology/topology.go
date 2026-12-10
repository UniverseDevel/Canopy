// Package topology turns network-operator objects into a graph for the Topology
// view: Devices with their ports, the links between them (intended by labels,
// observed by LLDP, judged by the operator), unmanaged neighbors, and every other
// object placed on the device, port or link it configures.
//
// It only reads what the cluster already holds; it never talks to a device.
package topology

import (
	"fmt"
	"net"
	"net/netip"
	"sort"
	"strings"

	"github.com/UniverseDevel/Canopy/internal/k8s"
)

// Labels and annotations the operator defines for physical links, without
// the group prefix (wireapi.dev/interface-neighbor).
const (
	NeighborLabel         = "interface-neighbor"     // the Interface at the other end
	NeighborRawAnnotation = "interface-neighbor-raw" // "(chassisID|sysName)::portID" for unmanaged peers
)

// Graph is the whole topology.
type Graph struct {
	Devices   []*Device   `json:"devices"`
	Externals []*External `json:"externals"`
	Links     []*Link     `json:"links"`
	Resources []*Resource `json:"resources"` // every object but Devices, placed
	Kinds     []KindInfo  `json:"kinds"`     // every served kind, also those with no objects
	Skipped   []string    `json:"skipped,omitempty"`
	Sessions  []*Session  `json:"sessions"` // routing layer: BGP sessions, OSPF and IS-IS adjacencies
	Segments  []*Segment  `json:"segments"` // overlay layer: VNIs
}

// KindInfo is one served kind and how many objects it has.
type KindInfo struct {
	Group    string `json:"group"`
	Kind     string `json:"kind"`
	Category string `json:"category"`
	Count    int    `json:"count"`
}

// Condition is a status condition.
type Condition struct {
	Type    string `json:"type"`
	Status  string `json:"status"`
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
}

// Device is a Device object with what it reports and what configures it.
type Device struct {
	ID           string            `json:"id"` // namespace/name
	Namespace    string            `json:"namespace"`
	Name         string            `json:"name"`
	Labels       map[string]string `json:"labels,omitempty"`
	Provider     string            `json:"provider,omitempty"`
	Address      string            `json:"address,omitempty"`
	Hostname     string            `json:"hostname,omitempty"`
	Manufacturer string            `json:"manufacturer,omitempty"`
	Model        string            `json:"model,omitempty"`
	Serial       string            `json:"serial,omitempty"`
	Firmware     string            `json:"firmware,omitempty"`
	Phase        string            `json:"phase,omitempty"`
	Ready        string            `json:"ready"`
	Paused       bool              `json:"paused"`
	PortSummary  string            `json:"portSummary,omitempty"`
	Conditions   []Condition       `json:"conditions,omitempty"`
	Spec         map[string]any    `json:"spec,omitempty"`
	// Ports are the device's physical ports (status.ports, plus physical
	// Interfaces the device didn't report); Logical are its other interfaces
	// (loopbacks, aggregates, subinterfaces, routed VLANs).
	Ports     []*Port  `json:"ports"`
	Logical   []*Port  `json:"logical"`
	Resources []string `json:"resources"` // IDs of the objects configuring it
	Routing   *Routing `json:"routing,omitempty"`
	Overlay   *Overlay `json:"overlay,omitempty"`
}

// Port is a physical port or a logical interface.
type Port struct {
	Name        string `json:"name"`
	Type        string `json:"type,omitempty"`
	Speeds      []int  `json:"speeds,omitempty"`
	Transceiver string `json:"transceiver,omitempty"`
	Reported    bool   `json:"reported"` // in the device's status.ports
	Iface       *Iface `json:"iface,omitempty"`
}

// Iface is the Interface object that configures a port.
type Iface struct {
	ID           string      `json:"id"` // resource ID
	Name         string      `json:"name"`
	Type         string      `json:"type,omitempty"`
	AdminState   string      `json:"adminState,omitempty"`
	Description  string      `json:"description,omitempty"`
	MTU          int64       `json:"mtu,omitempty"`
	IPv4         []string    `json:"ipv4,omitempty"`
	IPv6         []string    `json:"ipv6,omitempty"`
	Unnumbered   string      `json:"unnumbered,omitempty"` // the interface it borrows its address from
	MemberOf     string      `json:"memberOf,omitempty"`
	Ready        string      `json:"ready"`
	Configured   string      `json:"configured,omitempty"`
	Operational  string      `json:"operational,omitempty"` // True: up, False: down
	Reason       string      `json:"reason,omitempty"`      // of Ready, when not ready
	Message      string      `json:"message,omitempty"`
	Paused       bool        `json:"paused"`
	ReferencedBy []string    `json:"referencedBy,omitempty"` // IDs of objects that refer to it
	Neighbors    []Neighbor  `json:"neighbors,omitempty"`
	Conditions   []Condition `json:"conditions,omitempty"`
	Switchport   *Switchport `json:"switchport,omitempty"`
	Protocols    []string    `json:"protocols,omitempty"` // what runs on it: "OSPF UNDERLAY area 0", "VTEP source", ...
}

// Neighbor is an LLDP neighbor as the operator reports it.
type Neighbor struct {
	SystemName string `json:"systemName,omitempty"`
	ChassisID  string `json:"chassisId,omitempty"`
	PortID     string `json:"portId,omitempty"`
	Validation string `json:"validation,omitempty"`
}

// External is a neighbor without a Device object (e.g. a DCI router).
type External struct {
	ID        string   `json:"id"` // "ext:" + name
	Name      string   `json:"name"`
	ChassisID string   `json:"chassisId,omitempty"`
	Ports     []string `json:"ports"`
}

// Endpoint is one end of a link.
type Endpoint struct {
	Node  string `json:"node"` // Device ID or External ID
	Port  string `json:"port"`
	Iface string `json:"iface,omitempty"` // Interface resource ID
}

// Link states.
const (
	LinkVerified   = "verified"   // intended and seen by LLDP
	LinkMismatch   = "mismatch"   // intended, but LLDP sees something else
	LinkMissing    = "missing"    // intended, LLDP runs, but sees nothing
	LinkUnexpected = "unexpected" // seen by LLDP, not intended
	LinkUnknown    = "unknown"    // intended; there is no LLDP data to judge it
	// LinkNaming: intended and seen, but the operator reports PortMismatch only
	// because the two ends write the port differently (eth1/53, Ethernet1/53)
	LinkNaming = "naming"
)

// Link is a physical link.
type Link struct {
	ID       string   `json:"id"`
	A        Endpoint `json:"a"`
	B        Endpoint `json:"b"`
	State    string   `json:"state"`
	Intended bool     `json:"intended"` // by a neighbor label or annotation
	Observed bool     `json:"observed"` // by LLDP
	Detail   string   `json:"detail,omitempty"`
	Sources  []string `json:"sources"` // where it comes from, readable
	forms    []string // how the sources write the far port
}

// Ref is a reference from one object's spec to another object.
type Ref struct {
	Field    string `json:"field"` // spec path, e.g. spec.interfaceRefs[0]
	Kind     string `json:"kind,omitempty"`
	Name     string `json:"name"`
	Target   string `json:"target,omitempty"` // resource ID when it exists
	Resolved bool   `json:"resolved"`
}

// Resource is any operator object except Devices.
type Resource struct {
	ID          string            `json:"id"` // Kind/namespace/name
	Group       string            `json:"group"`
	Kind        string            `json:"kind"`
	Namespace   string            `json:"namespace"`
	Name        string            `json:"name"`
	Category    string            `json:"category"`
	Device      string            `json:"device,omitempty"` // Device ID it configures
	Via         string            `json:"via,omitempty"`    // when attached through another object's reference: that object's ID
	Ready       string            `json:"ready"`
	Reason      string            `json:"reason,omitempty"`
	Message     string            `json:"message,omitempty"`
	Paused      bool              `json:"paused"`
	Labels      map[string]string `json:"labels,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
	Spec        map[string]any    `json:"spec,omitempty"`
	Status      map[string]any    `json:"status,omitempty"`
	Conditions  []Condition       `json:"conditions,omitempty"`
	Refs        []Ref             `json:"refs,omitempty"`
	RefBy       []string          `json:"refBy,omitempty"`     // IDs of objects that refer to this one
	FromFiles   bool              `json:"fromFiles,omitempty"` // applied with kubectl apply (see k8s.Object.KubectlApplied)
	// Owner: the object that created this one (its controlling owner
	// reference, a Device owner left out: Device says that), with Target set
	// when it is in the graph. Objects with generated names (underlay-<hash>)
	// are told apart by it.
	Owner  *Ref `json:"owner,omitempty"`
	owners []k8s.Owner
}

// ResourceID is the ID of a non-Device object.
func ResourceID(kind, ns, name string) string { return kind + "/" + ns + "/" + name }

// Build makes the graph from every operator object of a namespace (or of all
// namespaces) and the kinds the cluster serves.
func Build(objs []k8s.Object, kinds []k8s.GroupKind) *Graph {
	b := &builder{g: &Graph{}, devices: map[string]*Device{}, res: map[string]*Resource{},
		byName: map[string][]*Resource{}, hosts: map[string]*Device{}, ext: map[string]*External{}, links: map[string]*Link{},
		lldpOn: map[string]bool{}}
	b.build(objs, kinds)
	return b.g
}

type builder struct {
	g       *Graph
	devices map[string]*Device   // by ID
	res     map[string]*Resource // by ID
	byName  map[string][]*Resource
	hosts   map[string]*Device // by name and reported hostname, lower case
	ext     map[string]*External
	links   map[string]*Link
	ifaces  map[string]*ifaceAt // Interface resource ID -> where it sits
	lldpOn  map[string]bool     // Device ID -> evidently runs LLDP (lldpDevice)
	extSeen map[string]bool     // external node -> LLDP saw it on some link
	// layers
	addrs    map[netip.Addr]*addrAt // interface address -> where it is
	sessions map[string]*Session
}

type ifaceAt struct {
	dev  *Device
	port *Port
	obj  *Resource
}

func (b *builder) build(objs []k8s.Object, kinds []k8s.GroupKind) {
	counts := map[string]int{}
	for i := range objs {
		o := &objs[i]
		counts[o.Group+"/"+o.Kind]++
		if o.Kind == "Device" && k8s.IsBaseGroup(o.Group) {
			b.addDevice(o)
		}
	}
	for i := range objs {
		o := &objs[i]
		if o.Kind == "Device" && k8s.IsBaseGroup(o.Group) {
			continue
		}
		r := newResource(o)
		b.res[r.ID] = r
		b.byName[r.Namespace+"/"+r.Name] = append(b.byName[r.Namespace+"/"+r.Name], r)
		b.g.Resources = append(b.g.Resources, r)
	}
	sort.Slice(b.g.Resources, func(i, j int) bool { return b.g.Resources[i].ID < b.g.Resources[j].ID })
	b.resolveRefs()
	b.resolveOwners()
	b.place()
	b.ports()
	b.linksFromObjects()
	b.layers()
	for _, k := range kinds {
		b.g.Kinds = append(b.g.Kinds, KindInfo{Group: k.Group, Kind: k.Kind, Category: Category(k.Group, k.Kind), Count: counts[k.Group+"/"+k.Kind]})
	}
	b.finish()
}

func (b *builder) addDevice(o *k8s.Object) {
	d := &Device{ID: o.Namespace + "/" + o.Name, Namespace: o.Namespace, Name: o.Name, Labels: o.Labels, Spec: o.Spec,
		Conditions: conditions(o.Status), Ports: []*Port{}, Logical: []*Port{}, Resources: []string{}}
	d.Provider = str(o.Spec, "provider")
	d.Address = str(o.Spec, "endpoint", "address")
	d.Hostname = str(o.Status, "hostname")
	d.Manufacturer = str(o.Status, "manufacturer")
	d.Model = str(o.Status, "model")
	d.Serial = str(o.Status, "serialNumber")
	d.Firmware = str(o.Status, "firmwareVersion")
	d.Phase = str(o.Status, "phase")
	d.PortSummary = str(o.Status, "portSummary")
	d.Ready = condStatus(d.Conditions, "Ready")
	d.Paused = paused(o)
	for _, p := range list(o.Status, "ports") {
		m, _ := p.(map[string]any)
		port := &Port{Name: str(m, "name"), Type: str(m, "type"), Transceiver: str(m, "transceiver"), Reported: true}
		for _, s := range list(m, "supportedSpeedsGbps") {
			if n, ok := toInt(s); ok {
				port.Speeds = append(port.Speeds, int(n))
			}
		}
		if port.Name != "" {
			d.Ports = append(d.Ports, port)
		}
	}
	b.devices[d.ID] = d
	b.hosts[strings.ToLower(o.Namespace+"/"+d.Name)] = d
	if d.Hostname != "" {
		b.hosts[strings.ToLower(o.Namespace+"/"+d.Hostname)] = d
	}
	b.g.Devices = append(b.g.Devices, d)
}

func newResource(o *k8s.Object) *Resource {
	r := &Resource{ID: ResourceID(o.Kind, o.Namespace, o.Name), Group: o.Group, Kind: o.Kind, Namespace: o.Namespace, Name: o.Name,
		Category: Category(o.Group, o.Kind), Labels: o.Labels, Annotations: o.Annotations, Spec: o.Spec, Status: o.Status, Conditions: conditions(o.Status), Paused: paused(o),
		FromFiles: o.KubectlApplied, owners: o.Owners}
	r.Ready = condStatus(r.Conditions, "Ready")
	for _, c := range r.Conditions {
		if c.Type == "Ready" && c.Status != "True" {
			r.Reason, r.Message = c.Reason, c.Message
		}
	}
	r.Refs = refs(o.Spec)
	return r
}

// resolveRefs points every reference at the object it names.
func (b *builder) resolveRefs() {
	for _, r := range b.g.Resources {
		for i := range r.Refs {
			ref := &r.Refs[i]
			cands := b.byName[r.Namespace+"/"+ref.Name]
			var hit *Resource
			for _, c := range cands {
				if ref.Kind != "" && c.Kind == ref.Kind {
					hit = c
					break
				}
			}
			if hit == nil && ref.Kind == "" {
				hit = pickByField(cands, ref.Field)
			}
			if hit == nil && ref.Kind == "Device" {
				if _, ok := b.devices[r.Namespace+"/"+ref.Name]; ok {
					ref.Target, ref.Resolved = r.Namespace+"/"+ref.Name, true
				}
				continue
			}
			if hit != nil {
				ref.Kind, ref.Target, ref.Resolved = hit.Kind, hit.ID, true
				hit.RefBy = append(hit.RefBy, r.ID)
			}
		}
	}
}

// resolveOwners sets each object's Owner: its controlling owner, else its
// first owner, that isn't a Device.
func (b *builder) resolveOwners() {
	for _, r := range b.g.Resources {
		var pick *k8s.Owner
		for i, o := range r.owners {
			if o.Kind == "Device" {
				continue
			}
			if pick == nil || o.Controller && !pick.Controller {
				pick = &r.owners[i]
			}
		}
		if pick == nil {
			continue
		}
		r.Owner = &Ref{Field: "metadata.ownerReferences", Kind: pick.Kind, Name: pick.Name}
		if hit := b.res[ResourceID(pick.Kind, r.Namespace, pick.Name)]; hit != nil {
			r.Owner.Target, r.Owner.Resolved = hit.ID, true
		}
	}
}

// pickByField chooses among same-named objects the one whose kind the field
// names (interfaceRefs -> Interface, vrfRef -> VRF).
func pickByField(cands []*Resource, field string) *Resource {
	if len(cands) == 1 {
		return cands[0]
	}
	f := strings.ToLower(field)
	var best *Resource
	for _, c := range cands {
		k := strings.ToLower(c.Kind)
		if strings.Contains(f, k) && (best == nil || len(c.Kind) > len(best.Kind)) {
			best = c
		}
	}
	return best
}

// place attaches every object to the Device it configures: by spec.deviceRef, or,
// for objects without one (provider configs), through the object referring to it.
func (b *builder) place() {
	for _, r := range b.g.Resources {
		if name := str(r.Spec, "deviceRef", "name"); name != "" {
			if _, ok := b.devices[r.Namespace+"/"+name]; ok {
				r.Device = r.Namespace + "/" + name
			}
		}
	}
	// a few rounds, for chains (BGPPeer -> BGPPeerConfig)
	for round := 0; round < 3; round++ {
		for _, r := range b.g.Resources {
			if r.Device != "" {
				continue
			}
			for _, by := range r.RefBy {
				if src := b.res[by]; src != nil && src.Device != "" {
					r.Device, r.Via = src.Device, src.ID
					break
				}
			}
		}
	}
	for _, r := range b.g.Resources {
		if d := b.devices[r.Device]; d != nil {
			d.Resources = append(d.Resources, r.ID)
		}
	}
}

// ports joins Interface objects to the ports they configure.
func (b *builder) ports() {
	b.ifaces = map[string]*ifaceAt{}
	for _, r := range b.g.Resources {
		if r.Kind != "Interface" || !k8s.IsBaseGroup(r.Group) {
			continue
		}
		d := b.devices[r.Device]
		if d == nil {
			continue
		}
		ifc := newIface(r)
		name := str(r.Spec, "name")
		var port *Port
		if ifc.Type == "Physical" || ifc.Type == "" {
			for _, p := range d.Ports {
				if p.Iface == nil && PortKey(p.Name) == PortKey(name) {
					port = p
					break
				}
			}
			if port == nil && ifc.Type == "Physical" {
				port = &Port{Name: name}
				d.Ports = append(d.Ports, port)
			}
		}
		if port == nil {
			port = &Port{Name: name, Type: strings.ToLower(ifc.Type)}
			d.Logical = append(d.Logical, port)
		}
		port.Iface = ifc
		b.ifaces[r.ID] = &ifaceAt{dev: d, port: port, obj: r}
	}
	for _, d := range b.devices {
		sort.SliceStable(d.Logical, func(i, j int) bool { return d.Logical[i].Name < d.Logical[j].Name })
	}
}

func newIface(r *Resource) *Iface {
	f := &Iface{ID: r.ID, Name: r.Name, Type: str(r.Spec, "type"), AdminState: str(r.Spec, "adminState"),
		Description: str(r.Spec, "description"), Ready: r.Ready, Reason: r.Reason, Message: r.Message, Paused: r.Paused,
		ReferencedBy: r.RefBy, Conditions: r.Conditions}
	if n, ok := toInt(get(r.Spec, "mtu")); ok {
		f.MTU = n
	}
	for _, a := range list(r.Spec, "ipv4", "addresses") {
		f.IPv4 = append(f.IPv4, fmt.Sprint(a))
	}
	for _, a := range list(r.Spec, "ipv6", "addresses") {
		f.IPv6 = append(f.IPv6, fmt.Sprint(a))
	}
	f.Unnumbered = str(r.Spec, "ipv4", "unnumbered", "interfaceRef", "name")
	f.MemberOf = str(r.Status, "memberOf", "name")
	f.Configured = condStatus(r.Conditions, "Configured")
	f.Operational = condStatus(r.Conditions, "Operational")
	for _, n := range list(r.Status, "neighbors") {
		m, _ := n.(map[string]any)
		f.Neighbors = append(f.Neighbors, Neighbor{SystemName: str(m, "systemName"), ChassisID: str(m, "chassisId"),
			PortID: str(m, "portId"), Validation: str(m, "validation")})
	}
	return f
}

// PortKey normalizes a port name so the names a device reports, Interface
// objects use and LLDP announces compare equal: Ethernet1/3, eth1/3 and
// ethernet-1/3 all become eth1/3.
func PortKey(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if strings.HasPrefix(s, "ethernet") {
		s = "eth" + strings.TrimPrefix(s, "ethernet")
	}
	return strings.ReplaceAll(s, "-", "")
}

// linksFromObjects makes the links: intended ones from the neighbor label and
// raw annotation, observed ones from LLDP, then judges each.
func (b *builder) linksFromObjects() {
	ids := make([]string, 0, len(b.ifaces))
	for id := range b.ifaces {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		at := b.ifaces[id]
		if at.port.Iface.Type != "Physical" {
			continue
		}
		local := Endpoint{Node: at.dev.ID, Port: at.port.Name, Iface: id}
		ns := at.obj.Namespace
		// intended: the Interface at the other end
		if peer := k8s.Label(at.obj.Labels, NeighborLabel); peer != "" {
			pid := ResourceID("Interface", ns, peer)
			if p := b.ifaces[pid]; p != nil {
				l := b.link(local, Endpoint{Node: p.dev.ID, Port: p.port.Name, Iface: pid})
				l.Intended = true
				l.addSource(fmt.Sprintf("label on %s: %s", at.obj.Name, peer))
			} else {
				l := b.link(local, Endpoint{Node: b.external(peer, "", "").ID, Port: "?"})
				l.Intended = true
				l.Detail = fmt.Sprintf("%s names Interface %s, which doesn't exist", at.obj.Name, peer)
				l.addSource(fmt.Sprintf("label on %s: %s", at.obj.Name, peer))
			}
		}
		// intended: an unmanaged peer
		if raw := b.annotation(at.obj, NeighborRawAnnotation); raw != "" {
			if host, port, ok := strings.Cut(raw, "::"); ok {
				l := b.link(local, b.endpointFor(ns, host, "", port))
				l.Intended = true
				l.addForm(port)
				l.addSource(fmt.Sprintf("annotation on %s: %s", at.obj.Name, raw))
			}
		}
		// observed: LLDP
		for _, n := range at.port.Iface.Neighbors {
			l := b.link(local, b.endpointFor(ns, n.SystemName, n.ChassisID, n.PortID))
			l.Observed = true
			l.addForm(n.PortID)
			src := fmt.Sprintf("LLDP on %s %s: %s %s", at.dev.Name, at.port.Name, firstNonEmpty(n.SystemName, n.ChassisID), n.PortID)
			if n.Validation != "" {
				src += " (" + n.Validation + ")"
				if n.Validation != "Verified" && l.Detail == "" {
					l.Detail = "operator: " + n.Validation
				}
			}
			l.addSource(src)
		}
	}
	// unmanaged neighbors LLDP has seen on some link: they run LLDP
	b.extSeen = map[string]bool{}
	for _, l := range b.links {
		if l.Observed {
			for _, e := range []Endpoint{l.A, l.B} {
				if strings.HasPrefix(e.Node, "ext:") {
					b.extSeen[e.Node] = true
				}
			}
		}
	}
	for _, l := range b.links {
		b.judge(l)
	}
}

// annotation reads an operator annotation (name without the group prefix).
func (b *builder) annotation(r *Resource, name string) string { return k8s.Label(r.Annotations, name) }

// endpointFor resolves an LLDP or annotation peer to a Device port, or an
// external node.
func (b *builder) endpointFor(ns, host, chassis, port string) Endpoint {
	if d := b.device(ns, host); d != nil {
		name := port
		for _, p := range d.Ports {
			if PortKey(p.Name) == PortKey(port) {
				name = p.Name
				break
			}
		}
		ep := Endpoint{Node: d.ID, Port: name}
		for id, at := range b.ifaces {
			if at.dev == d && PortKey(at.port.Name) == PortKey(name) && at.port.Iface.Type == "Physical" {
				ep.Iface = id
			}
		}
		return ep
	}
	e := b.external(host, chassis, port)
	return Endpoint{Node: e.ID, Port: port}
}

// device finds the Device a neighbor name means: its name or reported
// hostname, or, for a name with a domain (LLDP often announces
// spine01.example.net), the part before the first dot. An IP address is never
// shortened.
func (b *builder) device(ns, host string) *Device {
	if host == "" {
		return nil
	}
	if d := b.hosts[strings.ToLower(ns+"/"+host)]; d != nil {
		return d
	}
	if short, _, ok := strings.Cut(host, "."); ok && short != "" && net.ParseIP(host) == nil {
		return b.hosts[strings.ToLower(ns+"/"+short)]
	}
	return nil
}

func (b *builder) external(name, chassis, port string) *External {
	if name == "" {
		name = chassis
	}
	if name == "" {
		name = "unknown"
	}
	id := "ext:" + name
	e := b.ext[id]
	if e == nil {
		e = &External{ID: id, Name: name, ChassisID: chassis, Ports: []string{}}
		b.ext[id] = e
	}
	if chassis != "" && e.ChassisID == "" {
		e.ChassisID = chassis
	}
	if port != "" && port != "?" && !contains(e.Ports, port) {
		e.Ports = append(e.Ports, port)
	}
	return e
}

// link returns the link between two endpoints, creating it. Endpoints compare
// by node and normalized port, so both ends' LLDP reports meet in one link.
func (b *builder) link(x, y Endpoint) *Link {
	kx, ky := x.Node+"|"+PortKey(x.Port), y.Node+"|"+PortKey(y.Port)
	if ky < kx {
		x, y, kx, ky = y, x, ky, kx
	}
	id := kx + "--" + ky
	l := b.links[id]
	if l == nil {
		l = &Link{ID: id, A: x, B: y, Sources: []string{}}
		b.links[id] = l
		return l
	}
	if l.A.Iface == "" {
		l.A.Iface = x.Iface
	}
	if l.B.Iface == "" {
		l.B.Iface = y.Iface
	}
	return l
}

// addForm records how a source writes the link's far port.
func (l *Link) addForm(p string) {
	if p != "" && p != "?" && !contains(l.forms, p) {
		l.forms = append(l.forms, p)
	}
}

func (l *Link) addSource(s string) {
	if !contains(l.Sources, s) {
		l.Sources = append(l.Sources, s)
	}
}

// judge sets a link's state.
func (b *builder) judge(l *Link) {
	switch {
	case l.Intended && l.Observed:
		l.State = LinkVerified
		if strings.HasPrefix(l.Detail, "operator: ") {
			l.State = LinkMismatch
			// what's intended and what LLDP sees landed on this one link, so
			// the ports are the same once their names are normalized: the
			// operator compared the names as written
			if l.Detail == "operator: PortMismatch" {
				l.State = LinkNaming
				l.Detail = "the operator reports PortMismatch, but the intended port and the one LLDP sees are the same port written differently (" + b.portForms(l) + ")"
			}
		}
	case l.Intended:
		l.State = LinkMissing
		if ext := b.silentExternal(l); ext != "" {
			// a host without an LLDP agent: its silence proves nothing
			l.State = LinkUnknown
			if l.Detail == "" {
				l.Detail = nodeShort(ext) + " isn't managed and LLDP has never seen it on any link (no LLDP agent?), so the link can't be checked"
			}
		} else if !b.lldpKnown(l.A) && !b.lldpKnown(l.B) {
			l.State = LinkUnknown
			if l.Detail == "" {
				l.Detail = "no LLDP data: the operator doesn't report neighbors for these ports"
			}
		} else if b.mismatched(l) {
			l.State = LinkMismatch
		}
	default:
		l.State = LinkUnexpected
	}
}

// portForms lists how the link's sources write its far port, e.g.
// "eth1/53 = Ethernet1/53".
func (b *builder) portForms(l *Link) string {
	if len(l.forms) < 2 {
		return "the same port"
	}
	return strings.Join(l.forms, " = ")
}

// silentExternal is the unmanaged end of a link when LLDP has never seen
// that neighbor anywhere.
func (b *builder) silentExternal(l *Link) string {
	for _, e := range []Endpoint{l.A, l.B} {
		if strings.HasPrefix(e.Node, "ext:") && !b.extSeen[e.Node] {
			return e.Node
		}
	}
	return ""
}

// lldpKnown reports whether an empty neighbor list on a port means something:
// the port reports neighbors, or its Device evidently runs LLDP under the
// operator (another of its ports reports neighbors, or it has a ready LLDP
// object). Otherwise no neighbors may just mean the provider doesn't report
// them, and the link can't be judged.
func (b *builder) lldpKnown(e Endpoint) bool {
	at := b.ifaces[e.Iface]
	if at == nil {
		return false
	}
	return len(at.port.Iface.Neighbors) > 0 || b.lldpDevice(at.dev)
}

func (b *builder) lldpDevice(d *Device) bool {
	if v, ok := b.lldpOn[d.ID]; ok {
		return v
	}
	on := false
	for _, at := range b.ifaces {
		if at.dev == d && len(at.port.Iface.Neighbors) > 0 {
			on = true
		}
	}
	for _, id := range d.Resources {
		if r := b.res[id]; r != nil && r.Kind == "LLDP" && r.Ready == "True" {
			on = true
		}
	}
	b.lldpOn[d.ID] = on
	return on
}

// mismatched reports whether an intended link's ports see some other neighbor.
func (b *builder) mismatched(l *Link) bool {
	for _, e := range []Endpoint{l.A, l.B} {
		if at := b.ifaces[e.Iface]; at != nil && len(at.port.Iface.Neighbors) > 0 {
			return true
		}
	}
	return false
}

func (b *builder) finish() {
	for _, e := range b.ext {
		sort.Strings(e.Ports)
		b.g.Externals = append(b.g.Externals, e)
	}
	sort.Slice(b.g.Externals, func(i, j int) bool { return b.g.Externals[i].ID < b.g.Externals[j].ID })
	for _, l := range b.links {
		b.g.Links = append(b.g.Links, l)
	}
	sort.Slice(b.g.Links, func(i, j int) bool { return b.g.Links[i].ID < b.g.Links[j].ID })
	sort.Slice(b.g.Devices, func(i, j int) bool { return b.g.Devices[i].ID < b.g.Devices[j].ID })
	for _, d := range b.g.Devices {
		sort.Strings(d.Resources)
	}
	if b.g.Externals == nil {
		b.g.Externals = []*External{}
	}
	if b.g.Links == nil {
		b.g.Links = []*Link{}
	}
	if b.g.Resources == nil {
		b.g.Resources = []*Resource{}
	}
	if b.g.Sessions == nil {
		b.g.Sessions = []*Session{}
	}
	if b.g.Segments == nil {
		b.g.Segments = []*Segment{}
	}
}

func firstNonEmpty(s ...string) string {
	for _, x := range s {
		if x != "" {
			return x
		}
	}
	return ""
}

func contains(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}
