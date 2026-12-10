package k8s

import (
	"context"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

func TestWatchFollowsChanges(t *testing.T) {
	c, _ := fakeClient(t)
	ctx := context.Background()
	w, err := c.WatchObjects(ctx, "lab")
	if err != nil {
		t.Fatal(err)
	}
	defer c.StopWatches()
	objs, kinds, _ := w.Objects()
	if len(objs) != 3 || len(kinds) != 3 {
		t.Fatalf("%d objects, %d kinds", len(objs), len(kinds))
	}
	rev := w.Revision()
	// the same watch serves the next read
	if w2, _ := c.WatchObjects(ctx, "lab"); w2 != w {
		t.Error("a second read started another watch")
	}
	// a new object shows up without listing again, and the revision moves
	u := obj("Interface", "lab", "lo1", "leaf1")
	u.SetAnnotations(map[string]string{"kubectl.kubernetes.io/last-applied-configuration": "{}", "x": "y"})
	gvr := schema.GroupVersionResource{Group: DefaultGroup, Version: "v1alpha1", Resource: "interfaces"}
	if _, err := c.dyn.Resource(gvr).Namespace("lab").Create(ctx, u, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for w.Revision() == rev && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if w.Revision() == rev {
		t.Fatal("the revision didn't change after a create")
	}
	objs, _, _ = w.Objects()
	var lo1 *Object
	for i := range objs {
		if objs[i].Name == "lo1" {
			lo1 = &objs[i]
		}
	}
	if lo1 == nil || !lo1.KubectlApplied || lo1.Annotations["x"] != "y" || len(lo1.Annotations) != 1 {
		t.Errorf("lo1 = %+v", lo1)
	}
	c.StopWatches()
	if w3, _ := c.WatchObjects(ctx, "lab"); w3 == w {
		t.Error("a stopped watch was reused")
	}
}

func TestSameContentIgnoresBookkeeping(t *testing.T) {
	a := obj("Interface", "lab", "eth1", "leaf1")
	a.Object["status"] = map[string]any{"neighbors": []any{map[string]any{"systemName": "spine1", "expirationTime": "2026-12-02T06:55:35Z"}}}
	a.SetResourceVersion("1")
	b := a.DeepCopy()
	b.SetResourceVersion("2")
	b.Object["status"].(map[string]any)["neighbors"].([]any)[0].(map[string]any)["expirationTime"] = "2026-12-02T06:56:08Z"
	if !sameContent(a, b) {
		t.Error("a refreshed expiry counted as a change")
	}
	b.Object["status"].(map[string]any)["neighbors"].([]any)[0].(map[string]any)["systemName"] = "spine2"
	if sameContent(a, b) {
		t.Error("a new neighbor didn't count as a change")
	}
}
