package k8s

import (
	"context"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/tools/cache"
)

// Watching the operator's objects instead of listing them on every refresh:
// the first read lists and starts informers (one watch per kind), later reads
// come from their caches, and a revision counter says whether anything
// changed, so a view polling every few seconds costs the cluster nothing while
// nothing happens. A watch nobody reads for a while is stopped.

// watchIdle is how long a watch keeps running without a reader.
const watchIdle = 5 * time.Minute

// Watch is the cache of every operator object in a namespace ("" for all).
type Watch struct {
	ns      string
	kinds   []GroupKind
	skipped []string
	stores  []cache.Store
	gks     []GroupKind // the kind of each store
	rev     atomic.Uint64
	used    atomic.Int64 // unix nanoseconds of the last read
	stop    chan struct{}
}

type watches struct {
	mu sync.Mutex
	m  map[string]*Watch
}

// WatchObjects returns the cache for a namespace, starting it (and waiting for
// its first sync) when needed.
func (c *Client) WatchObjects(ctx context.Context, ns string) (*Watch, error) {
	c.watches.mu.Lock()
	if c.watches.m == nil {
		c.watches.m = map[string]*Watch{}
	}
	if w := c.watches.m[ns]; w != nil {
		c.watches.mu.Unlock()
		w.used.Store(time.Now().UnixNano())
		return w, nil
	}
	c.watches.mu.Unlock()

	// a list first: it finds the kinds this user may not read (RBAC), which
	// an informer would retry forever, and fails fast when the cluster is down
	_, kinds, skipped, err := c.AllObjects(ctx, ns)
	if err != nil {
		return nil, err
	}
	w := &Watch{ns: ns, kinds: kinds, skipped: skipped, stop: make(chan struct{})}
	w.used.Store(time.Now().UnixNano())
	f := dynamicinformer.NewFilteredDynamicSharedInformerFactory(c.dyn, 0, ns, nil)
	skip := map[string]bool{}
	for _, k := range skipped {
		skip[k] = true
	}
	bump := func(any) { w.rev.Add(1) }
	// an update counts only when more than bookkeeping changed: the operator
	// refreshes timestamps (an LLDP neighbor's expirationTime) all the time
	var synced []cache.InformerSynced
	for _, k := range kinds {
		if skip[k.Kind] {
			continue
		}
		inf := f.ForResource(schema.GroupVersionResource{Group: k.Group, Version: k.Version, Resource: k.Resource}).Informer()
		if _, err := inf.AddEventHandler(cache.ResourceEventHandlerFuncs{AddFunc: bump, UpdateFunc: func(o, n any) {
			if !sameContent(o, n) {
				bump(n)
			}
		}, DeleteFunc: bump}); err != nil {
			return nil, err
		}
		w.stores = append(w.stores, inf.GetStore())
		w.gks = append(w.gks, k)
		synced = append(synced, inf.HasSynced)
	}
	f.Start(w.stop)
	syncCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if !cache.WaitForCacheSync(syncCtx.Done(), synced...) {
		close(w.stop)
		return nil, apperr.New(apperr.ClassConnection, apperr.CodeTimeout, "watching the operator's objects in %s: the caches didn't fill within 30s", nsName(ns))
	}
	c.watches.mu.Lock()
	if old := c.watches.m[ns]; old != nil {
		// another request started one meanwhile: keep that, drop this
		c.watches.mu.Unlock()
		close(w.stop)
		return old, nil
	}
	c.watches.m[ns] = w
	c.watches.mu.Unlock()
	go c.reapIdle(ns, w)
	return w, nil
}

func nsName(ns string) string {
	if ns == "" {
		return "all namespaces"
	}
	return "namespace " + ns
}

// reapIdle stops a watch nobody read for watchIdle.
func (c *Client) reapIdle(ns string, w *Watch) {
	t := time.NewTicker(watchIdle / 5)
	defer t.Stop()
	for {
		select {
		case <-w.stop:
			return
		case <-t.C:
			if time.Since(time.Unix(0, w.used.Load())) > watchIdle {
				c.watches.mu.Lock()
				if c.watches.m[ns] == w {
					delete(c.watches.m, ns)
				}
				c.watches.mu.Unlock()
				close(w.stop)
				return
			}
		}
	}
}

// StopWatches stops every watch of the client (when it is replaced).
func (c *Client) StopWatches() {
	c.watches.mu.Lock()
	defer c.watches.mu.Unlock()
	for ns, w := range c.watches.m {
		close(w.stop)
		delete(c.watches.m, ns)
	}
}

// Revision changes whenever an object is added, changed or deleted.
func (w *Watch) Revision() string { return fmt.Sprintf("%p-%d", w, w.rev.Load()) }

// Objects is the cache's content, as AllObjects returns it.
func (w *Watch) Objects() ([]Object, []GroupKind, []string) {
	w.used.Store(time.Now().UnixNano())
	var objs []Object
	for i, st := range w.stores {
		for _, it := range st.List() {
			if u, ok := it.(*unstructured.Unstructured); ok {
				objs = append(objs, toObject(w.gks[i], u))
			}
		}
	}
	sort.SliceStable(objs, func(i, j int) bool {
		a, b := objs[i], objs[j]
		if a.Group+a.Kind != b.Group+b.Kind {
			return a.Group+a.Kind < b.Group+b.Kind
		}
		return a.Namespace+"/"+a.Name < b.Namespace+"/"+b.Name
	})
	return objs, w.kinds, w.skipped
}

// sameContent compares two versions of an object without what changes on
// every write: resourceVersion, managedFields and timestamps.
func sameContent(a, b any) bool {
	ua, ok1 := a.(*unstructured.Unstructured)
	ub, ok2 := b.(*unstructured.Unstructured)
	if !ok1 || !ok2 {
		return false
	}
	return reflect.DeepEqual(stripVolatile(ua.Object), stripVolatile(ub.Object))
}

func stripVolatile(v any) any {
	switch x := v.(type) {
	case map[string]any:
		m := make(map[string]any, len(x))
		for k, e := range x {
			if k == "resourceVersion" || k == "managedFields" || strings.HasSuffix(k, "Time") || strings.HasSuffix(k, "Timestamp") {
				continue
			}
			m[k] = stripVolatile(e)
		}
		return m
	case []any:
		l := make([]any, len(x))
		for i, e := range x {
			l[i] = stripVolatile(e)
		}
		return l
	}
	return v
}
