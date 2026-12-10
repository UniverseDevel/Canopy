package k8s

import (
	"context"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedisc "k8s.io/client-go/discovery/fake"
	fakedyn "k8s.io/client-go/dynamic/fake"
	clienttesting "k8s.io/client-go/testing"
)

// groupClient: a cluster serving Devices under the given groups, with one
// Device in each group of withDevices.
func groupClient(served []string, withDevices ...string) *Client {
	disc := &fakedisc.FakeDiscovery{Fake: &clienttesting.Fake{}}
	lists := map[schema.GroupVersionResource]string{}
	for _, g := range served {
		disc.Resources = append(disc.Resources, &metav1.APIResourceList{GroupVersion: g + "/v1alpha1",
			APIResources: []metav1.APIResource{{Name: "devices", Kind: "Device", Namespaced: true}}})
		lists[devicesOf(g)] = "DeviceList"
	}
	var objs []runtime.Object
	for _, g := range withDevices {
		// "+" marks Devices the operator reconciles (with a status)
		g, reconciled := strings.CutSuffix(g, "+")
		o := map[string]any{"apiVersion": g + "/v1alpha1", "kind": "Device", "metadata": map[string]any{"name": "leaf1", "namespace": "lab"}}
		if reconciled {
			o["status"] = map[string]any{"phase": "Running"}
		}
		objs = append(objs, &unstructured.Unstructured{Object: o})
	}
	return &Client{dyn: fakedyn.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), lists, objs...), disc: disc}
}

func TestGroupDetection(t *testing.T) {
	for name, tc := range map[string]struct {
		served, devices []string
		want            string
	}{
		"new only":               {[]string{DefaultGroup}, nil, DefaultGroup},
		"not migrated yet":       {[]string{LegacyGroup}, []string{LegacyGroup}, LegacyGroup},
		"migrating, old in use":  {[]string{DefaultGroup, LegacyGroup}, []string{LegacyGroup}, LegacyGroup},
		"migrating, both in use": {[]string{DefaultGroup, LegacyGroup}, []string{DefaultGroup + "+", LegacyGroup + "+"}, DefaultGroup},
		// Devices copied to the new group before the operator runs on it
		"migrating, copies not reconciled": {[]string{DefaultGroup, LegacyGroup}, []string{DefaultGroup, LegacyGroup + "+"}, LegacyGroup},
		"migrated, old copies left":        {[]string{DefaultGroup, LegacyGroup}, []string{DefaultGroup + "+", LegacyGroup}, DefaultGroup},
	} {
		c := groupClient(tc.served, tc.devices...)
		if g, err := c.Group(); err != nil || g != tc.want {
			t.Errorf("%s: Group() = %q, %v; want %q", name, g, err, tc.want)
		}
	}
	if _, err := groupClient(nil).Group(); err == nil {
		t.Error("no operator: Group() should fail")
	}
	c := groupClient([]string{DefaultGroup})
	c.group, c.fixedGroup = "example.org", true
	if g, _ := c.Group(); g != "example.org" || c.redetect() {
		t.Errorf("a configured group is used as is and never re-detected: %q", g)
	}
	ds, err := groupClient([]string{LegacyGroup}, LegacyGroup).Devices(context.Background(), "")
	if err != nil || len(ds) != 1 {
		t.Errorf("Devices on a cluster not migrated yet = %v, %v", ds, err)
	}
}

func TestGroupHelpers(t *testing.T) {
	if BaseGroup("nx.cisco.wireapi.dev") != DefaultGroup || BaseGroup("evpn."+LegacyGroup) != LegacyGroup || BaseGroup("apps") != "" {
		t.Error("BaseGroup")
	}
	if !IsBaseGroup(DefaultGroup) || IsBaseGroup("nx.cisco.wireapi.dev") || IsBaseGroup("") {
		t.Error("IsBaseGroup")
	}
	if !Paused(map[string]string{LegacyGroup + "/paused": "true"}) || !Paused(map[string]string{"wireapi.dev/paused": "true"}) || Paused(nil) {
		t.Error("Paused")
	}
	if Label(map[string]string{"wireapi.dev/role": "leaf"}, "role") != "leaf" || Label(map[string]string{"other/role": "x"}, "role") != "" {
		t.Error("Label")
	}
	AddGroup("example.org")
	if BaseGroup("nx.cisco.example.org") != "example.org" {
		t.Error("a configured group is known after AddGroup")
	}
}
