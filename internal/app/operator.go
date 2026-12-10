package app

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/fixtures"
	"github.com/UniverseDevel/Canopy/internal/k8s"
	"github.com/UniverseDevel/Canopy/internal/live"
)

// OperatorOptions select the cluster and how Canopy reaches the devices the
// operator manages (the devices' addresses are often only reachable from the
// cluster network, so jump hosts can be given).
type OperatorOptions struct {
	k8s.Options
	Jumps         []string `json:"jumps,omitempty"`
	IdentityFiles []string `json:"identityFiles,omitempty"`
	TimeoutSec    int      `json:"timeoutSec,omitempty"`
	OperatorRepo  string   `json:"operatorRepo,omitempty"` // for fixtures
	// Profile names the UI's cluster profile the options come from; the
	// web server resolves it ("" for the active one) and records it on the
	// sessions it opens.
	Profile string `json:"profile,omitempty"`
	// ProfileErr: the profile asked for doesn't exist (any more); reported
	// when a cluster is needed, so no other cluster is used instead.
	ProfileErr string `json:"-"`
}

type opState struct {
	mu  sync.Mutex
	cl  *k8s.Client
	key string
}

var op opState

// Operator returns a client for the cluster (cached per kubeconfig and context).
func (s *Service) Operator(o OperatorOptions) (*k8s.Client, error) {
	if o.ProfileErr != "" {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "%s", o.ProfileErr)
	}
	// the kubeconfig files' times are part of the key: a kubeconfig written
	// again (a new cluster port, refreshed credentials) gets a new client
	key := o.Kubeconfig + "\x00" + o.Context + "\x00" + o.Group + "\x00" + kubeconfigStamp(o.Kubeconfig)
	op.mu.Lock()
	defer op.mu.Unlock()
	if op.cl != nil && op.key == key {
		return op.cl, nil
	}
	cl, err := k8s.New(o.Options)
	if err != nil {
		return nil, err
	}
	if op.cl != nil {
		op.cl.StopWatches() // the old client's caches would never be read again
	}
	op.cl, op.key = cl, key
	return cl, nil
}

// kubeconfigStamp names the kubeconfig files client-go reads (the given
// one, else $KUBECONFIG's, else ~/.kube/config) with their modification times.
func kubeconfigStamp(kubeconfig string) string {
	files := []string{kubeconfig}
	if kubeconfig == "" {
		files = filepath.SplitList(os.Getenv("KUBECONFIG"))
		if len(files) == 0 {
			if home, err := os.UserHomeDir(); err == nil {
				files = []string{filepath.Join(home, ".kube", "config")}
			}
		}
	}
	var b strings.Builder
	for _, f := range files {
		if fi, err := os.Stat(f); err == nil {
			fmt.Fprintf(&b, "%s@%d;", f, fi.ModTime().UnixNano())
		}
	}
	return b.String()
}

// ConnectDevice connects to a Device the way the operator does: its address,
// basic-auth Secret and TLS Secrets, plus the given jump hosts.
func (s *Service) ConnectDevice(ctx context.Context, o OperatorOptions, ns, name string, extra Target) (*Session, error) {
	cl, err := s.Operator(o)
	if err != nil {
		return nil, err
	}
	cr, err := cl.DeviceCredentials(ctx, ns, name)
	if err != nil {
		return nil, err
	}
	t := extra
	t.Address, t.Username, t.Password = cr.Address, cr.Username, cr.Password
	t.CAPEM, t.CertPEM, t.KeyPEM = cr.CAPEM, cr.CertPEM, cr.KeyPEM
	// Like the operator: TLS always; without a CA in the Device, the server
	// certificate isn't verified.
	t.Insecure = false
	t.SkipVerify = len(cr.CAPEM) == 0
	t.Label = fmt.Sprintf("k8s:%s/%s", ns, name)
	fromOptions := len(t.Jumps) == 0 && len(o.Jumps) > 0
	if len(t.Jumps) == 0 {
		t.Jumps, t.IdentityFiles = o.Jumps, o.IdentityFiles
	}
	if t.TimeoutSec == 0 {
		t.TimeoutSec = o.TimeoutSec
	}
	sess, err := s.Connect(ctx, t)
	if err != nil {
		// a jump host that fails is often one that doesn't belong here (a lab's,
		// from the run configuration): say where it comes from
		if e := apperr.As(err); fromOptions && e.Details["jumpHost"] != "" && e.Hint == "" {
			e.Hint = fmt.Sprintf("the jump host %s comes from the cluster settings (⚙ in NetOp) or 'canopy ui --operator-jump'; "+
				"change it there, or choose to connect directly", strings.Join(o.Jumps, ", "))
			return nil, e
		}
		return nil, err
	}
	sess.Device = &DeviceRef{Namespace: ns, Name: name, Provider: cr.Provider, Profile: o.Profile}
	return sess, nil
}

// DeviceRef links a session to a Device CR.
type DeviceRef struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Provider  string `json:"provider"`
	Profile   string `json:"profile,omitempty"` // the UI's cluster profile
}

// VerifyLeaf is one checked leaf.
type VerifyLeaf struct {
	Path     string `json:"path"`
	Expected any    `json:"expected,omitempty"`
	Actual   any    `json:"actual,omitempty"`
	Status   string `json:"status"` // ok, mismatch, missing; after delete: ok (gone), other (a value the resource doesn't set), present
	From     string `json:"from,omitempty"`
	// the leaf as the fixture has it, before the resource's values were put in
	FixturePath  string `json:"fixturePath,omitempty"`
	FixtureValue any    `json:"fixtureValue,omitempty"`
}

// Verification is the QA verdict for one resource.
type Verification struct {
	Resource   k8s.Resource `json:"resource"`
	Device     string       `json:"device"`
	Fixture    string       `json:"fixture"`
	Mode       string       `json:"mode"`    // applied or deleted
	Verdict    string       `json:"verdict"` // pass, fail, unknown
	Reasons    []string     `json:"reasons"`
	Leaves     []VerifyLeaf `json:"leaves"`
	Alternates []string     `json:"alternates,omitempty"` // other fixtures for the kind
	ElapsedMs  int64        `json:"elapsedMs"`

	// What decided what was checked, and where.
	Address     string      `json:"address,omitempty"`     // the device address Canopy read from
	Jumps       []string    `json:"jumps,omitempty"`       // SSH jump hosts on the way; none: direct
	Provider    string      `json:"provider,omitempty"`    // the Device's spec.provider
	FixtureDir  string      `json:"fixtureDir,omitempty"`  // the provider's folder in the checkout
	FixtureFile string      `json:"fixtureFile,omitempty"` // the fixture's full path
	DeviceInfo  *k8s.Device `json:"deviceInfo,omitempty"`  // the Device as the operator reports it
}

// Verify checks a resource against the device behind a session: the leaves the
// provider's fixture for that kind writes, mapped onto the live resource's
// spec, must be on the device with the expected values (or gone, after delete).
// The resource's own status (Ready, Paused, generation) is part of the verdict.
// After a delete the resource is gone; deletedYAML, when given (the YAML that
// was applied, e.g. a sample's), says which leaves to check instead of the
// fixture's own resource.
func (s *Service) Verify(ctx context.Context, o OperatorOptions, id, kind, ns, name string, deleted bool, fixtureName, deletedYAML string) (*Verification, error) {
	start := time.Now()
	sess, err := s.Session(id)
	if err != nil {
		return nil, err
	}
	if sess.Device == nil {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "session %s is not connected through the operator; connect the Device first", id)
	}
	cl, err := s.Operator(o)
	if err != nil {
		return nil, err
	}
	v := &Verification{Device: sess.Label, Mode: "applied", Reasons: []string{}, Leaves: []VerifyLeaf{},
		Address: sess.Address, Jumps: sess.Jumps, Provider: sess.Device.Provider}
	provider := sess.Device.Provider
	if u, err := cl.Device(ctx, sess.Device.Namespace, sess.Device.Name); err == nil {
		d := k8s.ToDevice(u)
		v.DeviceInfo = &d
		// The Device may have been changed or recreated since Canopy connected
		// to it: its provider now decides the fixtures, not the one at connect.
		if d.Provider != "" && d.Provider != provider {
			v.Reasons = append(v.Reasons, fmt.Sprintf("the Device's provider changed from %s to %s since Canopy connected; using %s", provider, d.Provider, d.Provider))
			provider = d.Provider
			sess.Device = &DeviceRef{Namespace: sess.Device.Namespace, Name: sess.Device.Name, Provider: provider, Profile: sess.Device.Profile}
		}
	}
	v.Provider = provider
	var spec map[string]any
	if deleted {
		v.Mode = "deleted"
		v.Resource = k8s.Resource{Kind: kind, Namespace: ns, Name: name}
	} else {
		r, err := cl.GetResource(ctx, kind, ns, name)
		if err != nil {
			return nil, err
		}
		v.Resource, spec = *r, r.Spec
		if ref, _ := r.Spec["deviceRef"].(map[string]any); ref == nil || ref["name"] != sess.Device.Name {
			v.Reasons = append(v.Reasons, fmt.Sprintf("the resource's deviceRef is not %s", sess.Device.Name))
		}
	}
	repo, err := fixtures.FindRepo(o.OperatorRepo)
	if err != nil {
		return nil, err
	}
	v.FixtureDir = fixtures.Dir(repo, provider)
	all, err := fixtures.Load(v.FixtureDir)
	if err != nil {
		return nil, err
	}
	fk := v.Resource.Kind
	if fk == "" {
		fk = kind
	}
	// the fixture that tests this kind and best matches the resource's shape;
	// one chosen by name wins
	fx, alternates := fixtures.Pick(all, fk, spec)
	if fixtureName != "" {
		var named *fixtures.Fixture
		var rest []string
		for _, f := range all {
			if f.CR(fk) == nil {
				continue
			}
			if f.File == fixtureName {
				named = f
			} else {
				rest = append(rest, f.File)
			}
		}
		if named != nil {
			fx, alternates = named, rest
		}
	}
	v.Alternates = alternates
	if fx != nil && !strings.EqualFold(fx.Primary(), fk) {
		v.Reasons = append(v.Reasons, fmt.Sprintf("no fixture tests %s on its own; %s tests %s and also writes that one's leaves", fk, fx.File, fx.Primary()))
	}
	if fx == nil {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "no fixture for %s in %s", kind, provider).
			WithHint("the provider may not support this kind")
	}
	v.Fixture = fx.File
	v.FixtureFile = filepath.Join(v.FixtureDir, fx.File)
	k := v.Resource.Kind
	if k == "" {
		k = kind
	}
	if deleted {
		// Spec is gone: use what was applied when known, else the fixture's own.
		spec, _ = fx.CR(k)["spec"].(map[string]any)
		if deletedYAML != "" {
			docs, err := decodeDocs([]byte(deletedYAML))
			if err != nil {
				return nil, apperr.Wrap(apperr.ClassUsage, apperr.CodeUsage, err).WithHint("the deleted resource's YAML could not be read")
			}
			for _, d := range docs {
				if strings.EqualFold(str(d, "kind"), k) {
					if sp, ok := d["spec"].(map[string]any); ok {
						spec = sp
					}
					break
				}
			}
		}
	}
	leaves, gone, err := fixtures.Expected(fx, k, spec)
	if err != nil {
		return nil, err
	}
	check := leaves
	if deleted {
		// what the resource set at each path, to tell its value from another
		// one (a device default, e.g. SR Linux's welcome banner)
		set := map[string]fixtures.Leaf{}
		for _, l := range leaves {
			set[l.Path] = l
		}
		check = nil
		for _, g := range gone {
			l := set[g.Path]
			l.Path, l.FixturePath = g.Path, g.FixturePath
			if l.From == "" {
				l.From = g.From
			}
			check = append(check, l)
		}
	}
	check = keyIndexed(check)
	// leaves the fixture writes for the resources this one depends on (the BGP
	// of a BGP peer) belong to those: the fixtures testing them write them too
	if !deleted {
		dep := fx.DependencyPaths(all, fk)
		// a list element holding a dependency's leaf is that dependency's
		depElem := map[string]string{}
		for i := range check {
			if k, ok := dep[fixtures.NormPath(check[i].FixturePath)]; ok && check[i].Skip == "" {
				check[i].Skip = "written for the " + k + " this resource depends on"
				if e := elemOf(check[i].Path); e != "" {
					depElem[e] = k
				}
			}
		}
		for i := range check {
			if k, ok := depElem[elemOf(check[i].Path)]; ok && check[i].Skip == "" {
				check[i].Skip = "written for the " + k + " this resource depends on"
			}
		}
		if diff := fixtures.BoolDiff(fx, fk, spec); len(diff) > 0 {
			v.Reasons = append(v.Reasons, "on/off fields differ from the fixture's ("+strings.Join(diff, ", ")+"): leaves they control can't be mapped and may show as mismatches")
		}
	}
	extra := fixtures.ExtraValues(fx, fk, spec)
	skipped := 0
	for _, l := range check {
		if l.Skip != "" && !deleted {
			// depends on config this resource doesn't have: not comparable
			v.Leaves = append(v.Leaves, VerifyLeaf{Path: l.Path, Expected: l.Value, Status: "skipped", Actual: l.Skip, FixturePath: l.FixturePath, FixtureValue: l.FixtureValue})
			skipped++
			continue
		}
		actual, found, err := readLeaf(ctx, s, id, l.Path)
		vl := VerifyLeaf{Path: l.Path, Expected: l.Value, From: l.From, Actual: actual, FixturePath: l.FixturePath, FixtureValue: l.FixtureValue}
		switch {
		case err != nil:
			vl.Status, vl.Actual = "error", apperr.As(err).Message
		case deleted && found && l.Value != nil && !equal(l.Value, actual):
			vl.Status = "other" // the resource's value is gone; something else is there
		case deleted && found:
			vl.Status = "present"
		case deleted:
			vl.Status = "ok"
		case !found && fmt.Sprint(l.Value) == "DME_UNSET_PROPERTY_MARKER":
			vl.Status = "ok" // NX-OS's "unset": absent is the same
		case !found:
			vl.Status = "missing"
		case equal(l.Value, actual):
			vl.Status = "ok"
		case !deleted && extra[fmt.Sprint(actual)] != "":
			// the resource sets a field the fixture doesn't, and the device
			// has its value: the fixture's default isn't what to expect
			vl.Status, vl.From = "ok", extra[fmt.Sprint(actual)]+" (not in the fixture)"
		default:
			vl.Status = "mismatch"
		}
		v.Leaves = append(v.Leaves, vl)
	}
	ok := len(v.Leaves) > skipped
	others, unread, wrong := 0, 0, 0
	for _, l := range v.Leaves {
		switch {
		case l.Status == "skipped":
		case l.Status == "other":
			others++
		case l.Status == "error":
			unread++
			ok = false
		case l.Status != "ok":
			wrong++
			ok = false
		}
	}
	if !deleted {
		if v.Resource.Ready != "True" {
			v.Reasons = append(v.Reasons, "the resource is not Ready ("+v.Resource.Ready+")")
		}
		if v.Resource.Paused {
			v.Reasons = append(v.Reasons, "the resource is paused")
		}
		if v.Resource.Observed != 0 && v.Resource.Observed != v.Resource.Generation {
			v.Reasons = append(v.Reasons, fmt.Sprintf("not reconciled yet (generation %d, observed %d)", v.Resource.Generation, v.Resource.Observed))
		}
	}
	switch {
	case len(v.Leaves) == 0:
		v.Verdict = "unknown"
		v.Reasons = append(v.Reasons, "the fixture defines no device leaves to check")
	case len(v.Leaves) == skipped:
		v.Verdict = "unknown"
		v.Reasons = append(v.Reasons, "every leaf of the fixture depends on config this resource doesn't set")
	case ok && len(v.Reasons) == 0:
		v.Verdict = "pass"
	case wrong == 0 && unread > 0 && len(v.Reasons) == 0:
		// nothing differs; some leaves just couldn't be read
		v.Verdict = "unknown"
		v.Reasons = append(v.Reasons, fmt.Sprintf("%d leaf(s) couldn't be read from the device; the rest match", unread))
	default:
		v.Verdict = "fail"
	}
	if others > 0 {
		// a note, not a reason to fail
		v.Reasons = append(v.Reasons, fmt.Sprintf("%d leaf(s) hold a value the resource doesn't set (e.g. the device's default): its own value is gone", others))
	}
	v.ElapsedMs = time.Since(start).Milliseconds()
	s.Log.Info("verify", "kind", kind, "name", name, "device", v.Device, "fixture", v.Fixture, "verdict", v.Verdict)
	return v, nil
}

// elemOf is a path up to its last list element ("/a/L-list[k=v]").
func elemOf(p string) string {
	if i := strings.LastIndex(p, "]"); i >= 0 {
		return p[:i+1]
	}
	return ""
}

func readLeaf(ctx context.Context, s *Service, id, path string) (any, bool, error) {
	res, err := s.Get(ctx, id, live.GetRequest{Paths: []string{path}})
	if err != nil {
		ae := apperr.As(err)
		if ae.GRPCCode == "NotFound" || strings.Contains(strings.ToLower(ae.Message), "not found") {
			return nil, false, nil
		}
		return nil, false, err
	}
	if len(res.Flat) == 0 {
		return nil, false, nil
	}
	// The leaf itself, or the single value under it.
	for _, u := range res.Flat {
		return u.Value, true, nil
	}
	return nil, false, nil
}

func equal(a, b any) bool {
	return fmt.Sprint(a) == fmt.Sprint(b)
}
