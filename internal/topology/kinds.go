package topology

import (
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/UniverseDevel/Canopy/internal/k8s"
)

// Categories group kinds by what they configure; the view draws or lists each
// category in its own place. Every kind the operator serves has one (see
// TestEveryKindHasACategory); a kind added to the operator later lands in
// "other" until it's classified here.
const (
	CatInterfaces = "interfaces" // ports and logical interfaces
	CatLink       = "link"       // per-link protocols: LLDP, BFD, MACsec
	CatRouting    = "routing"    // BGP, IGPs, multicast, static routes, VRFs
	CatOverlay    = "overlay"    // VLANs, EVPN, VXLAN, multihoming, border gateways
	CatPolicy     = "policy"     // prefix/community sets, route maps, ACLs
	CatSystem     = "system"     // management plane: users, AAA, NTP, DNS, logging...
	CatProvider   = "provider"   // vendor-specific settings referenced by other objects
	CatIPAM       = "ipam"       // address and index pools, claims
	CatFabric     = "fabric"     // fabric-wide intent that generates other objects
	CatOther      = "other"
)

var categories = map[string]string{
	"Interface": CatInterfaces,

	"LLDP": CatLink, "BFD": CatLink, "MacSec": CatLink,

	"BGP": CatRouting, "BGPPeer": CatRouting, "OSPF": CatRouting, "ISIS": CatRouting, "PIM": CatRouting,
	"StaticRoute": CatRouting, "VRF": CatRouting,

	"VLAN": CatOverlay, "EVPNInstance": CatOverlay, "NetworkVirtualizationEdge": CatOverlay,
	"EthernetSegment": CatOverlay, "BorderGateway": CatOverlay, "VPCDomain": CatOverlay,

	"PrefixSet": CatPolicy, "CommunitySet": CatPolicy, "RoutingPolicy": CatPolicy, "AccessControlList": CatPolicy,

	"AAA": CatSystem, "User": CatSystem, "NTP": CatSystem, "DNS": CatSystem, "Syslog": CatSystem, "SNMP": CatSystem,
	"Banner": CatSystem, "Certificate": CatSystem, "ManagementAccess": CatSystem, "DHCPRelay": CatSystem,
	"ConfigBackup": CatSystem, "ConsoleConnection": CatSystem, "Probe": CatSystem, "System": CatSystem,

	"Claim": CatIPAM, "IPAddress": CatIPAM, "IPAddressPool": CatIPAM, "IPPrefix": CatIPAM, "IPPrefixPool": CatIPAM,
	"Index": CatIPAM, "IndexPool": CatIPAM,

	"Fabric": CatFabric, "Network": CatFabric, "NetworkAttachment": CatFabric,
}

// Category is the category of a kind.
func Category(group, kind string) string {
	if c, ok := categories[kind]; ok {
		return c
	}
	// vendor groups (nx.cisco.networking...) hold settings objects named *Config
	if group != k8s.Group && strings.HasSuffix(kind, "Config") {
		return CatProvider
	}
	return CatOther
}

// refs finds every reference in a spec: fields named *Ref (an object with a
// name) and *Refs (a list of them), at any depth. deviceRef is the placement,
// not a reference, and secretRef points at Secrets, which aren't operator
// objects.
func refs(spec map[string]any) []Ref {
	var out []Ref
	var walk func(path string, v any)
	walk = func(path string, v any) {
		switch x := v.(type) {
		case map[string]any:
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				p := path + "." + k
				switch {
				case k == "deviceRef" || strings.HasSuffix(strings.ToLower(k), "secretref"):
					continue
				case strings.HasSuffix(k, "Ref"):
					if m, ok := x[k].(map[string]any); ok {
						if r, ok := refOf(p, k, m); ok {
							out = append(out, r)
						}
						continue
					}
				case strings.HasSuffix(k, "Refs"):
					if l, ok := x[k].([]any); ok {
						for i, e := range l {
							if m, ok := e.(map[string]any); ok {
								if r, ok := refOf(fmt.Sprintf("%s[%d]", p, i), k, m); ok {
									out = append(out, r)
								}
							}
						}
						continue
					}
				}
				walk(p, x[k])
			}
		case []any:
			for i, e := range x {
				walk(fmt.Sprintf("%s[%d]", path, i), e)
			}
		}
	}
	walk("spec", spec)
	return out
}

// refOf reads one reference; the kind comes from the reference itself or from
// the field name (interfaceRef -> Interface).
func refOf(path, key string, m map[string]any) (Ref, bool) {
	name, _ := m["name"].(string)
	if name == "" {
		return Ref{}, false
	}
	kind, _ := m["kind"].(string)
	if kind == "" {
		kind = kindFromField(key)
	}
	return Ref{Field: path, Kind: kind, Name: name}, true
}

// kindFromField maps a reference field to the kind it names when that's clear;
// otherwise the kind is left for resolveRefs to find by name.
func kindFromField(key string) string {
	k := strings.ToLower(strings.TrimSuffix(strings.TrimSuffix(key, "s"), "Ref"))
	switch {
	case strings.HasSuffix(k, "interface"):
		return "Interface"
	case k == "vrf":
		return "VRF"
	case k == "vlan":
		return "VLAN"
	case k == "bgppeer":
		return "BGPPeer"
	case k == "bgp":
		return "BGP"
	case k == "prefixset":
		return "PrefixSet"
	case k == "communityset":
		return "CommunitySet"
	case k == "routingpolicy":
		return "RoutingPolicy"
	}
	return ""
}

// ---- unstructured helpers ----

func get(m map[string]any, path ...string) any {
	var v any = m
	for _, p := range path {
		mm, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = mm[p]
	}
	return v
}

func str(m map[string]any, path ...string) string {
	switch v := get(m, path...).(type) {
	case string:
		return v
	case nil:
		return ""
	default:
		return fmt.Sprint(v)
	}
}

func list(m map[string]any, path ...string) []any {
	l, _ := get(m, path...).([]any)
	return l
}

func toInt(v any) (int64, bool) {
	switch n := v.(type) {
	case int64:
		return n, true
	case int:
		return int64(n), true
	case int32:
		return int64(n), true
	case float64:
		return int64(n), true
	case string:
		i, err := strconv.ParseInt(n, 10, 64)
		return i, err == nil
	}
	return 0, false
}

func conditions(status map[string]any) []Condition {
	var out []Condition
	for _, c := range list(status, "conditions") {
		m, _ := c.(map[string]any)
		out = append(out, Condition{Type: str(m, "type"), Status: str(m, "status"), Reason: str(m, "reason"), Message: str(m, "message")})
	}
	return out
}

func condStatus(cs []Condition, t string) string {
	for _, c := range cs {
		if c.Type == t {
			return c.Status
		}
	}
	return "Unknown"
}

func paused(o *k8s.Object) bool {
	p, _ := get(o.Spec, "paused").(bool)
	return p || o.Annotations[k8s.PausedAnnotation] != ""
}
