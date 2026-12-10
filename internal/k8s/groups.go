package k8s

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/UniverseDevel/Canopy/internal/apperr"
)

// network-operator's API groups. It moved from networking.metal.ironcore.dev
// to wireapi.dev (ironcore-dev/network-operator#767, 2026-12); clusters are
// migrated one by one, so Canopy reads both. The vendor and feature groups
// are sub-groups of these (nx.cisco.wireapi.dev, evpn.wireapi.dev), and the
// operator's labels and annotations use the base group as their prefix
// (wireapi.dev/paused).
const (
	DefaultGroup = "wireapi.dev"
	LegacyGroup  = "networking.metal.ironcore.dev"
)

var (
	groupsMu sync.RWMutex
	groups   = []string{DefaultGroup, LegacyGroup}
)

// KnownGroups lists the operator base groups Canopy knows: the default, the
// legacy one, and any configured for a cluster (Options.Group).
func KnownGroups() []string {
	groupsMu.RLock()
	defer groupsMu.RUnlock()
	return slices.Clone(groups)
}

// AddGroup makes a configured base group known (for labels and annotations).
func AddGroup(g string) {
	if g == "" {
		return
	}
	groupsMu.Lock()
	defer groupsMu.Unlock()
	if !slices.Contains(groups, g) {
		groups = append(groups, g)
	}
}

// BaseGroup returns the operator base group g is or belongs to
// (nx.cisco.wireapi.dev → wireapi.dev), or "" for another group.
func BaseGroup(g string) string {
	best := ""
	for _, b := range KnownGroups() {
		if (g == b || strings.HasSuffix(g, "."+b)) && len(b) > len(best) {
			best = b
		}
	}
	return best
}

// IsBaseGroup reports whether g is an operator base group (not a sub-group).
func IsBaseGroup(g string) bool { return g != "" && BaseGroup(g) == g }

// PausedKey is the paused annotation of a base group.
func PausedKey(base string) string { return base + "/paused" }

// Paused reports whether the annotations pause an object, under any known group.
func Paused(ann map[string]string) bool {
	for _, b := range KnownGroups() {
		if ann[PausedKey(b)] != "" {
			return true
		}
	}
	return false
}

// Label returns an operator label (name without prefix, e.g. "device-name")
// under any known group.
func Label(labels map[string]string, name string) string {
	for _, b := range KnownGroups() {
		if v := labels[b+"/"+name]; v != "" {
			return v
		}
	}
	return ""
}

// Group is the cluster's operator base group: the configured one, else the
// one the cluster serves (detected once). A cluster that serves both while
// it is migrated may hold the Devices in both, copied before the operator
// runs on the new group: it uses the group whose Devices the operator
// reconciles (they have a status), then one that has Devices at all, the
// new group first.
func (c *Client) Group() (string, error) {
	c.groupMu.Lock()
	defer c.groupMu.Unlock()
	if c.group != "" {
		return c.group, nil
	}
	served, err := c.servedGroups()
	if err != nil {
		return "", err
	}
	if len(served) == 0 {
		return "", noDevicesErr(c.Context, nil)
	}
	c.group = served[0]
	if len(served) > 1 {
		best := 0
		for _, g := range served {
			l, err := c.dyn.Resource(devicesOf(g)).List(context.Background(), metav1.ListOptions{Limit: 1})
			score := 0
			if err == nil && len(l.Items) > 0 {
				score = 1
				if st, ok := l.Items[0].Object["status"].(map[string]any); ok && len(st) > 0 {
					score = 2
				}
			}
			if score > best {
				best, c.group = score, g
			}
		}
	}
	return c.group, nil
}

// redetect forgets a detected group (not a configured one) and the kinds
// discovered for it; it reports whether there was one to forget.
func (c *Client) redetect() bool {
	c.groupMu.Lock()
	if c.fixedGroup || c.group == "" {
		c.groupMu.Unlock()
		return false
	}
	c.group = ""
	c.groupMu.Unlock()
	c.kindsMu.Lock()
	c.kinds, c.allKinds = nil, nil
	c.kindsMu.Unlock()
	return true
}

// servedGroups lists the known base groups whose Devices the cluster serves,
// in KnownGroups order.
func (c *Client) servedGroups() ([]string, error) {
	sg, err := c.disc.ServerGroups()
	if err != nil {
		return nil, k8sErr(err)
	}
	var out []string
	for _, b := range KnownGroups() {
		for _, g := range sg.Groups {
			if g.Name != b {
				continue
			}
			rs, err := c.disc.ServerResourcesForGroupVersion(devicesOf(b).GroupVersion().String())
			if apierrors.IsNotFound(err) {
				continue
			}
			if err != nil {
				return nil, k8sErr(err)
			}
			for _, r := range rs.APIResources {
				if r.Name == "devices" {
					out = append(out, b)
				}
			}
		}
	}
	return out, nil
}

func devicesOf(group string) schema.GroupVersionResource {
	return schema.GroupVersionResource{Group: group, Version: "v1alpha1", Resource: "devices"}
}

func (c *Client) deviceGVR() (schema.GroupVersionResource, error) {
	g, err := c.Group()
	if err != nil {
		return schema.GroupVersionResource{}, err
	}
	return devicesOf(g), nil
}

// noDevicesErr: the cluster doesn't serve network-operator's Devices under
// any known group (a listing of an existing resource is never "not found",
// even in a namespace that doesn't exist).
func noDevicesErr(context string, err error) error {
	if context == "" {
		context = "(current)"
	}
	msg := fmt.Sprintf("context %s has no network-operator Devices: the cluster serves none of devices.%s", context, strings.Join(KnownGroups(), ", devices."))
	if err != nil {
		msg += fmt.Sprintf(" (%v)", err)
	}
	return apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "%s", msg).
		WithHint("choose the context of the cluster where network-operator's resources are, in ⚙ (with Gardener, the shoot cluster, not the seed that runs the controller); if the operator uses another API group, set it in the cluster's settings")
}
