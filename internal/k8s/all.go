package k8s

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// GroupKind is one kind served by an operator API group: the core group
// (wireapi.dev, or networking.metal.ironcore.dev before) or one of its sub-groups (nx.cisco..., evpn...,
// overlay..., pool...).
type GroupKind struct {
	Group    string `json:"group"`
	Version  string `json:"version"`
	Kind     string `json:"kind"`
	Resource string `json:"resource"` // plural
}

// Object is any operator object, reduced to what a reader needs.
type Object struct {
	Group       string            `json:"group"`
	Kind        string            `json:"kind"`
	Namespace   string            `json:"namespace"`
	Name        string            `json:"name"`
	Labels      map[string]string `json:"labels,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
	Spec        map[string]any    `json:"spec,omitempty"`
	Status      map[string]any    `json:"status,omitempty"`
	Generation  int64             `json:"generation"`
	// KubectlApplied: created or updated by client-side kubectl apply (it left
	// its last-applied annotation), so likely kept in files that a later apply
	// would restore.
	KubectlApplied bool `json:"kubectlApplied,omitempty"`
	// Owners: metadata.ownerReferences, the objects that created this one
	// (an EVPNInterconnect for the OSPF and Interfaces it makes).
	Owners []Owner `json:"owners,omitempty"`
}

// Owner is one owner reference; owners are in the object's namespace.
type Owner struct {
	Kind       string `json:"kind"`
	Name       string `json:"name"`
	Controller bool   `json:"controller,omitempty"`
}

// inGroup reports whether g is the base group or one of its sub-groups.
func inGroup(g, base string) bool { return g == base || strings.HasSuffix(g, "."+base) }

// AllKinds discovers the kinds of every operator API group, Device included
// (cached like Kinds).
func (c *Client) AllKinds() ([]GroupKind, error) {
	c.kindsMu.Lock()
	defer c.kindsMu.Unlock()
	if c.allKinds != nil && time.Since(c.allKindsAt) < discoveryTTL {
		return c.allKinds, nil
	}
	base, err := c.Group()
	if err != nil {
		return nil, err
	}
	sg, err := c.disc.ServerGroups()
	if err != nil {
		return nil, k8sErr(err)
	}
	var out []GroupKind
	for _, g := range sg.Groups {
		// only the cluster's group: one being migrated serves the old and
		// the new, with the same objects in both
		if !inGroup(g.Name, base) {
			continue
		}
		gv := g.Name + "/" + g.PreferredVersion.Version
		rl, err := c.disc.ServerResourcesForGroupVersion(gv)
		if err != nil {
			if apierrors.IsNotFound(err) {
				continue
			}
			return nil, k8sErr(err)
		}
		for _, r := range rl.APIResources {
			if strings.Contains(r.Name, "/") || !r.Namespaced {
				continue // subresources; cluster-scoped kinds have no place in a namespace
			}
			out = append(out, GroupKind{Group: g.Name, Version: g.PreferredVersion.Version, Kind: r.Kind, Resource: r.Name})
		}
	}
	if len(out) == 0 {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "the cluster doesn't serve %s (is network-operator installed?)", base)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Group+out[i].Kind < out[j].Group+out[j].Kind })
	c.allKinds, c.allKindsAt = out, time.Now()
	return out, nil
}

// AllObjects lists every object of every operator kind in a namespace (all
// namespaces when ns is empty). Kinds that can't be listed for RBAC are skipped
// and named in skipped.
func (c *Client) AllObjects(ctx context.Context, ns string) (objs []Object, kinds []GroupKind, skipped []string, err error) {
	kinds, err = c.AllKinds()
	if err != nil {
		return nil, nil, nil, err
	}
	per := make([][]Object, len(kinds))
	errs := make([]error, len(kinds))
	parallel(len(kinds), 12, func(i int) {
		k := kinds[i]
		l, err := c.dyn.Resource(schema.GroupVersionResource{Group: k.Group, Version: k.Version, Resource: k.Resource}).Namespace(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			errs[i] = err
			return
		}
		for j := range l.Items {
			per[i] = append(per[i], toObject(k, &l.Items[j]))
		}
	})
	failed := 0
	var firstErr error
	for i := range kinds {
		objs = append(objs, per[i]...)
		if errs[i] != nil {
			failed++
			skipped = append(skipped, kinds[i].Kind)
			if firstErr == nil && !apierrors.IsForbidden(errs[i]) {
				firstErr = errs[i]
			}
		}
	}
	if failed == len(kinds) && firstErr != nil {
		return nil, nil, nil, k8sErr(firstErr)
	}
	return objs, kinds, skipped, nil
}

// toObject reduces an object to what a reader needs. Annotations are copied:
// objects from an informer's cache must not be changed.
func toObject(k GroupKind, u *unstructured.Unstructured) Object {
	o := Object{Group: k.Group, Kind: k.Kind, Namespace: u.GetNamespace(), Name: u.GetName(),
		Labels: u.GetLabels(), Generation: u.GetGeneration()}
	if a := u.GetAnnotations(); a != nil {
		o.Annotations = make(map[string]string, len(a))
		for key, v := range a {
			if key == "kubectl.kubernetes.io/last-applied-configuration" {
				o.KubectlApplied = true
				continue
			}
			o.Annotations[key] = v
		}
	}
	for _, r := range u.GetOwnerReferences() {
		o.Owners = append(o.Owners, Owner{Kind: r.Kind, Name: r.Name, Controller: r.Controller != nil && *r.Controller})
	}
	o.Spec, _ = u.Object["spec"].(map[string]any)
	o.Status, _ = u.Object["status"].(map[string]any)
	return o
}
