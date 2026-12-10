package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sort"
	"strings"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
)

// Editing operator objects from the Topology view. Every change can be tried
// first as a server-side dry run, which runs the operator's admission webhooks
// without storing anything. A spec edit replaces the whole spec and carries
// the resourceVersion the editor started from, so a change someone made in
// between is refused instead of overwritten.

// EditResult is what an edit did, or would do on a dry run.
type EditResult struct {
	DryRun          bool           `json:"dryRun"`
	ResourceVersion string         `json:"resourceVersion,omitempty"` // after the edit (unchanged on a dry run)
	Spec            map[string]any `json:"spec,omitempty"`            // as the server stored it, or would
	Changes         []Change       `json:"changes"`
}

// Change is one changed spec field.
type Change struct {
	Path string `json:"path"` // spec.ipv4.addresses
	Old  string `json:"old,omitempty"`
	New  string `json:"new,omitempty"` // empty: removed
}

// ObjectRef names one operator object.
type ObjectRef struct {
	Group     string `json:"group"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
}

func (r ObjectRef) String() string { return r.Kind + " " + r.Namespace + "/" + r.Name }

// resourceOf finds the API resource of an operator kind in any operator group.
func (c *Client) resourceOf(ref ObjectRef) (dynamic.ResourceInterface, GroupKind, error) {
	kinds, err := c.AllKinds()
	if err != nil {
		return nil, GroupKind{}, err
	}
	for _, k := range kinds {
		if k.Kind == ref.Kind && (ref.Group == "" || k.Group == ref.Group) {
			gvr := schema.GroupVersionResource{Group: k.Group, Version: k.Version, Resource: k.Resource}
			return c.dyn.Resource(gvr).Namespace(ref.Namespace), k, nil
		}
	}
	return nil, GroupKind{}, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "%s isn't a kind network-operator serves", ref.Kind)
}

// GetSpec reads an object's spec and resourceVersion.
func (c *Client) GetSpec(ctx context.Context, ref ObjectRef) (map[string]any, string, error) {
	ri, _, err := c.resourceOf(ref)
	if err != nil {
		return nil, "", err
	}
	u, err := ri.Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return nil, "", editErr(ref, err)
	}
	spec, _ := u.Object["spec"].(map[string]any)
	return spec, u.GetResourceVersion(), nil
}

// UpdateSpec replaces an object's spec. resourceVersion is the one the edit
// started from: when the object changed since, the update is refused.
func (c *Client) UpdateSpec(ctx context.Context, ref ObjectRef, resourceVersion string, spec map[string]any, dryRun bool) (*EditResult, error) {
	ri, _, err := c.resourceOf(ref)
	if err != nil {
		return nil, err
	}
	u, err := ri.Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return nil, editErr(ref, err)
	}
	if resourceVersion != "" && u.GetResourceVersion() != resourceVersion {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%s changed since the editor opened (resourceVersion %s, now %s); reopen it to start from the current spec", ref, resourceVersion, u.GetResourceVersion())
	}
	old, _ := u.Object["spec"].(map[string]any)
	u.Object["spec"] = normalize(spec)
	out, err := ri.Update(ctx, u, metav1.UpdateOptions{FieldManager: "canopy", DryRun: dryRunOpt(dryRun)})
	if err != nil {
		return nil, editErr(ref, err)
	}
	return result(old, out, dryRun), nil
}

// PatchSpec merges fields into an object's spec (a JSON merge patch; a nil
// value removes the field).
func (c *Client) PatchSpec(ctx context.Context, ref ObjectRef, fields map[string]any, dryRun bool) (*EditResult, error) {
	ri, _, err := c.resourceOf(ref)
	if err != nil {
		return nil, err
	}
	u, err := ri.Get(ctx, ref.Name, metav1.GetOptions{})
	if err != nil {
		return nil, editErr(ref, err)
	}
	old, _ := u.Object["spec"].(map[string]any)
	data, err := json.Marshal(map[string]any{"spec": fields})
	if err != nil {
		return nil, err
	}
	out, err := ri.Patch(ctx, ref.Name, types.MergePatchType, data, metav1.PatchOptions{FieldManager: "canopy", DryRun: dryRunOpt(dryRun)})
	if err != nil {
		return nil, editErr(ref, err)
	}
	return result(old, out, dryRun), nil
}

// DeleteNamed deletes an object; on a dry run the server checks that it could.
func (c *Client) DeleteNamed(ctx context.Context, ref ObjectRef, dryRun bool) error {
	ri, _, err := c.resourceOf(ref)
	if err != nil {
		return err
	}
	return editErr(ref, ri.Delete(ctx, ref.Name, metav1.DeleteOptions{DryRun: dryRunOpt(dryRun)}))
}

// SetPausedRef pauses or resumes any operator object (SetPaused handles only
// the core group).
func (c *Client) SetPausedRef(ctx context.Context, ref ObjectRef, paused bool) error {
	ri, _, err := c.resourceOf(ref)
	if err != nil {
		return err
	}
	val := "null"
	if paused {
		val = `"true"`
	}
	base := BaseGroup(ref.Group)
	if base == "" {
		var err error
		if base, err = c.Group(); err != nil {
			return err
		}
	}
	patch := fmt.Sprintf(`{"metadata":{"annotations":{%q:%s}}}`, PausedKey(base), val)
	_, err = ri.Patch(ctx, ref.Name, types.MergePatchType, []byte(patch), metav1.PatchOptions{})
	return editErr(ref, err)
}

func dryRunOpt(on bool) []string {
	if on {
		return []string{metav1.DryRunAll}
	}
	return nil
}

func result(old map[string]any, out *unstructured.Unstructured, dryRun bool) *EditResult {
	spec, _ := out.Object["spec"].(map[string]any)
	return &EditResult{DryRun: dryRun, ResourceVersion: out.GetResourceVersion(), Spec: spec, Changes: Diff(old, spec)}
}

// editErr explains API errors: a refusal by validation or a webhook is the
// user's to fix, not a connection problem.
func editErr(ref ObjectRef, err error) error {
	switch {
	case err == nil:
		return nil
	case apierrors.IsInvalid(err), apierrors.IsBadRequest(err):
		return apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%s: refused: %s", ref, apiMessage(err))
	case apierrors.IsConflict(err):
		return apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%s changed meanwhile; reopen it: %s", ref, apiMessage(err))
	case apierrors.IsNotFound(err):
		return apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "%s doesn't exist (any more)", ref)
	case strings.Contains(err.Error(), "admission webhook"):
		return apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%s: refused: %s", ref, apiMessage(err))
	}
	return k8sErr(err)
}

func apiMessage(err error) string {
	if s, ok := err.(apierrors.APIStatus); ok && s.Status().Message != "" {
		return s.Status().Message
	}
	return err.Error()
}

// normalize makes decoded YAML/JSON fit an unstructured object: whole numbers
// become int64, other numbers float64, nested maps map[string]any.
func normalize(v map[string]any) map[string]any {
	out, _ := normalizeValue(v).(map[string]any)
	return out
}

func normalizeValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[k] = normalizeValue(e)
		}
		return m
	case map[any]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			m[fmt.Sprint(k)] = normalizeValue(e)
		}
		return m
	case []any:
		l := make([]any, len(x))
		for i, e := range x {
			l[i] = normalizeValue(e)
		}
		return l
	case int:
		return int64(x)
	case int32:
		return int64(x)
	case uint64:
		return int64(x)
	case float64:
		if x == float64(int64(x)) {
			return int64(x)
		}
		return x
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		f, _ := x.Float64()
		return f
	}
	return v
}

// Diff lists the fields that differ between two specs, by path. Lists are
// compared as a whole.
func Diff(old, new map[string]any) []Change {
	a, b := map[string]any{}, map[string]any{}
	flatten("spec", normalizeValue(old), a)
	flatten("spec", normalizeValue(new), b)
	var out []Change
	for p, v := range b {
		if o, ok := a[p]; !ok || !reflect.DeepEqual(o, v) {
			out = append(out, Change{Path: p, Old: show(a[p]), New: show(v)})
		}
	}
	for p, v := range a {
		if _, ok := b[p]; !ok {
			out = append(out, Change{Path: p, Old: show(v)})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	if out == nil {
		out = []Change{}
	}
	return out
}

func flatten(path string, v any, into map[string]any) {
	if m, ok := v.(map[string]any); ok && len(m) > 0 {
		for k, e := range m {
			flatten(path+"."+k, e, into)
		}
		return
	}
	if v != nil {
		into[path] = v
	}
}

func show(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	b, _ := json.Marshal(v)
	return string(b)
}
