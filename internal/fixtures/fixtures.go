// Package fixtures reads network-operator's gNMI test fixtures (.txtar files in
// test/gnmi/testdata/<provider>/) and derives the device leaves a resource is
// expected to produce.
package fixtures

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/live"
	"golang.org/x/tools/txtar"
	"gopkg.in/yaml.v3"
)

// Fixture is one .txtar file.
type Fixture struct {
	File    string           `json:"file"`
	Title   string           `json:"title"`
	CRs     []map[string]any `json:"crs"` // all resources in the file
	Preload any              `json:"preload,omitempty"`
	Expect  any              `json:"expect,omitempty"`
	Delete  any              `json:"delete,omitempty"`
}

// Kinds returns the kinds of the fixture's resources.
func (f *Fixture) Kinds() []string {
	var out []string
	for _, cr := range f.CRs {
		if k, _ := cr["kind"].(string); k != "" {
			out = append(out, k)
		}
	}
	return out
}

// CR returns the fixture's resource of a kind.
func (f *Fixture) CR(kind string) map[string]any {
	for _, cr := range f.CRs {
		if k, _ := cr["kind"].(string); strings.EqualFold(k, kind) {
			return cr
		}
	}
	return nil
}

// Dir finds the fixtures folder of a provider in an operator checkout.
func Dir(operatorRepo, provider string) string {
	return filepath.Join(operatorRepo, "test", "gnmi", "testdata", provider)
}

// FindRepo returns the operator checkout: explicit (--operator-repo), else the
// one chosen in the UI (Fixtures tab), else
// $CANOPY_OPERATOR_REPO, else a network-operator folder next to the working
// directory. A folder given or chosen must be a checkout: falling back to
// another one would quietly show the wrong fixtures.
func FindRepo(explicit string) (string, error) {
	if explicit == "" {
		explicit = Choice().Current
	}
	if explicit != "" {
		if !isCheckout(explicit) {
			return "", apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "%s is not a network-operator checkout (no test/gnmi/testdata)", explicit).
				WithHint("choose the repository's top folder")
		}
		abs, _ := filepath.Abs(explicit)
		return abs, nil
	}
	cands := []string{os.Getenv("CANOPY_OPERATOR_REPO"), filepath.Join("..", "network-operator")}
	for _, c := range cands {
		if c == "" {
			continue
		}
		if st, err := os.Stat(filepath.Join(c, "test", "gnmi", "testdata")); err == nil && st.IsDir() {
			abs, _ := filepath.Abs(c)
			return abs, nil
		}
	}
	return "", apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "network-operator checkout not found").
		WithHint("choose the checkout in the Fixtures tab, pass --operator-repo or set CANOPY_OPERATOR_REPO")
}

// Load reads all fixtures of a provider.
func Load(dir string) ([]*Fixture, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.txtar"))
	if err != nil {
		return nil, apperr.Wrap(apperr.ClassUsage, apperr.CodeUsage, err)
	}
	if len(files) == 0 {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "no fixtures in %s", dir)
	}
	sort.Strings(files)
	var out []*Fixture
	for _, file := range files {
		f, err := Parse(file)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, nil
}

// Parse reads one fixture file.
func Parse(file string) (*Fixture, error) {
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, apperr.Wrap(apperr.ClassUsage, apperr.CodeUsage, err)
	}
	return ParseBytes(filepath.Base(file), b)
}

// ParseBytes parses fixture text.
func ParseBytes(name string, b []byte) (*Fixture, error) {
	a := txtar.Parse(b)
	f := &Fixture{File: name, Title: strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(a.Comment)), "#"))}
	for _, af := range a.Files {
		body := strings.TrimSpace(string(af.Data))
		switch af.Name {
		case "state/preload", "state/expect", "state/delete":
			if body == "" {
				continue
			}
			d := json.NewDecoder(strings.NewReader(body))
			d.UseNumber()
			var v any
			if err := d.Decode(&v); err != nil {
				return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "%s %s: %v", f.File, af.Name, err)
			}
			switch af.Name {
			case "state/preload":
				f.Preload = v
			case "state/expect":
				f.Expect = v
			default:
				f.Delete = v
			}
		default:
			dec := yaml.NewDecoder(strings.NewReader(body))
			for {
				var cr map[string]any
				if err := dec.Decode(&cr); err != nil {
					break
				}
				if cr != nil {
					f.CRs = append(f.CRs, cr)
				}
			}
		}
	}
	return f, nil
}

func flat(v any) []live.Update {
	var out []live.Update
	if v == nil {
		return out
	}
	live.Flatten("/", v, func(p string, x any) { out = append(out, live.Update{Path: p, Value: x}) })
	return out
}

// Leaf is an expected device leaf.
type Leaf struct {
	Path  string `json:"path"`
	Value any    `json:"value"`
	// From names the spec field the value (or a key in the path) came from.
	From string `json:"from,omitempty"`
	// FixturePath and FixtureValue are the leaf as the fixture has it, before
	// the live resource's values were put in.
	FixturePath  string `json:"fixturePath,omitempty"`
	FixtureValue any    `json:"fixtureValue,omitempty"`
	// Skip says why the leaf can't be compared: its value or a key in its path
	// is the fixture's example value of a field the live resource doesn't set
	// (or that another resource of the fixture sets), so the device's value
	// depends on config this resource doesn't have.
	Skip string `json:"skip,omitempty"`
}

// Touched returns the leaves the fixture's resources add or change on the
// device (expect minus preload), and the ones removed again on delete. Paths
// stay as the fixture has them, module prefixes included: that's how the
// operator sends them, and a device may tell its models apart by them (SR
// Linux reads "openconfig-system:system" as OpenConfig, "system" as native).
func (f *Fixture) Touched() (applied []Leaf, removed []string) {
	pre, exp := leafMap(f.Preload), leafMap(f.Expect)
	for _, p := range sortedKeys(exp) {
		if v, ok := pre[p]; !ok || fmt.Sprint(v) != fmt.Sprint(exp[p]) {
			applied = append(applied, Leaf{Path: p, Value: exp[p]})
		}
	}
	if f.Delete != nil {
		del := leafMap(f.Delete)
		for _, p := range sortedKeys(exp) {
			if _, ok := del[p]; !ok {
				removed = append(removed, p)
			}
		}
	}
	return applied, removed
}

func leafMap(v any) map[string]any {
	m := map[string]any{}
	for _, u := range flat(v) {
		m[u.Path] = u.Value
	}
	return m
}

func sortedKeys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// specValues flattens a spec to field path -> string value (scalars only).
func specValues(v any, prefix string, out map[string]string) {
	switch x := v.(type) {
	case map[string]any:
		for k, vv := range x {
			specValues(vv, join(prefix, k), out)
		}
	case []any:
		for i, vv := range x {
			specValues(vv, fmt.Sprintf("%s[%d]", prefix, i), out)
		}
	case bool, nil:
		// booleans are too ambiguous to map
	default:
		out[prefix] = fmt.Sprint(x)
	}
}

func join(p, k string) string {
	if p == "" {
		return k
	}
	return p + "." + k
}

// Expected maps the fixture's touched leaves onto a live resource: values (and
// list keys in paths) that equal a field of the fixture's resource spec are
// replaced by the live resource's value of the same field. Leaves that don't
// come from the spec keep the fixture's value. gone are the leaves the
// fixture's delete removes, mapped the same way (no values).
func Expected(f *Fixture, kind string, liveSpec map[string]any) ([]Leaf, []Leaf, error) {
	cr := f.CR(kind)
	if cr == nil {
		return nil, nil, apperr.New(apperr.ClassUsage, apperr.CodeNotFound, "fixture %s has no %s", f.File, kind)
	}
	fixSpec, _ := cr["spec"].(map[string]any)
	fv, lv := map[string]string{}, map[string]string{}
	specValues(fixSpec, "", fv)
	specValues(liveSpec, "", lv)
	// fixture value -> (field, live value), longest values first so they win
	type sub struct{ field, from, to string }
	var subs []sub
	for field, v := range fv {
		if l, ok := lv[field]; ok && len(v) >= 2 && !strings.HasPrefix(field, "deviceRef") {
			subs = append(subs, sub{field, v, l})
		}
	}
	sort.Slice(subs, func(i, j int) bool { return len(subs[i].from) > len(subs[j].from) })
	// every example value in the fixture's specs that the live resource doesn't
	// supply: a leaf still carrying one depends on config this resource lacks
	unmapped := map[string]string{} // value -> "Kind.field"
	for _, c := range f.CRs {
		k, _ := c["kind"].(string)
		sv := map[string]string{}
		cs, _ := c["spec"].(map[string]any)
		specValues(cs, "", sv)
		for field, v := range sv {
			if len(v) < 2 || strings.HasPrefix(field, "deviceRef") {
				continue
			}
			if strings.EqualFold(k, kind) {
				if _, ok := lv[field]; ok {
					continue // mapped above
				}
			}
			if _, ok := unmapped[v]; !ok {
				unmapped[v] = k + " " + field
			}
		}
	}
	for _, x := range subs {
		delete(unmapped, x.from)
	}
	applied, removed := f.Touched()
	mapStr := func(s string) (string, string) {
		for _, x := range subs {
			if s == x.from {
				return x.to, x.field
			}
		}
		// a composite value ("vxlan-10100" for VNI 10100): replace the token
		for _, x := range subs {
			if len(x.from) >= 2 && containsToken(s, x.from) {
				return replaceToken(s, x.from, x.to), x.field
			}
		}
		return s, ""
	}
	dependsOn := func(path string, value any) string {
		for v, field := range unmapped {
			if strings.Contains(path, "="+v+"]") {
				return "its path is keyed by " + field + ", which this resource doesn't set"
			}
			if s := fmt.Sprint(value); s == v || containsToken(s, v) && len(v) >= 3 {
				return "its value comes from " + field + ", which this resource doesn't set"
			}
		}
		return ""
	}
	mapPath := func(p string) (string, string) {
		used := ""
		for _, x := range subs {
			old := "=" + x.from + "]"
			if strings.Contains(p, old) {
				p = strings.ReplaceAll(p, old, "="+x.to+"]")
				used = x.field
			}
		}
		return p, used
	}
	var out []Leaf
	for _, l := range applied {
		p, pf := mapPath(l.Path)
		leaf := Leaf{Path: p, Value: l.Value, From: pf, FixturePath: l.Path, FixtureValue: l.Value}
		if s, ok := l.Value.(string); ok {
			if v, field := mapStr(s); field != "" {
				leaf.Value, leaf.From = v, field
			}
		} else if n, ok := l.Value.(json.Number); ok {
			if v, field := mapStr(string(n)); field != "" {
				leaf.Value, leaf.From = json.Number(v), field
			}
		}
		if leaf.From == "" {
			leaf.Skip = dependsOn(leaf.Path, leaf.Value)
		} else if why := dependsOn(leaf.Path, nil); why != "" {
			leaf.Skip = why
		}
		out = append(out, leaf)
	}
	var gone []Leaf
	for _, p := range removed {
		mp, pf := mapPath(p)
		gone = append(gone, Leaf{Path: mp, From: pf, FixturePath: p})
	}
	return out, gone, nil
}

// Export writes a fixture in network-operator's .txtar layout: the resource
// YAML (section "<kind plural>/<name>"), and state/preload, state/expect and
// state/delete as JSON trees (any may be nil).
func Export(title string, crYAML []byte, preload, expect, del any) ([]byte, error) {
	var cr map[string]any
	if err := yaml.Unmarshal(crYAML, &cr); err != nil || cr == nil {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "resource YAML: %v", err)
	}
	kind, _ := cr["kind"].(string)
	meta, _ := cr["metadata"].(map[string]any)
	name, _ := meta["name"].(string)
	if kind == "" || name == "" {
		return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "the resource needs kind and metadata.name")
	}
	a := &txtar.Archive{Comment: []byte("# " + title + "\n")}
	a.Files = append(a.Files, txtar.File{Name: strings.ToLower(kind) + "s/" + name, Data: append(bytesTrim(crYAML), '\n', '\n')})
	for _, s := range []struct {
		name string
		v    any
	}{{"state/preload", preload}, {"state/expect", expect}, {"state/delete", del}} {
		if s.v == nil {
			continue
		}
		b, err := json.MarshalIndent(s.v, "", "  ")
		if err != nil {
			return nil, apperr.Wrap(apperr.ClassInternal, apperr.CodeInternal, err)
		}
		a.Files = append(a.Files, txtar.File{Name: s.name, Data: append(append([]byte("\n"), b...), '\n', '\n')})
	}
	return txtar.Format(a), nil
}

func bytesTrim(b []byte) []byte { return []byte(strings.TrimSpace(string(b))) }

// Primary is the kind the fixture tests: its last resource. The resources
// before it are what that one needs (an Interface for a BGP peer's source).
func (f *Fixture) Primary() string {
	if len(f.CRs) == 0 {
		return ""
	}
	k, _ := f.CRs[len(f.CRs)-1]["kind"].(string)
	return k
}

// Pick chooses the fixture that tests a kind and best matches a live spec:
// among the fixtures whose primary resource is the kind, the one whose spec
// shares the most fields with the live one (a matching type counts most), then
// the one with the fewest other resources. Only when no fixture tests the kind
// does one that merely contains it qualify. The rest are alternates.
func Pick(all []*Fixture, kind string, liveSpec map[string]any) (best *Fixture, alternates []string) {
	type cand struct {
		f     *Fixture
		score int
	}
	var cands []cand
	for _, f := range all {
		if strings.EqualFold(f.Primary(), kind) {
			cands = append(cands, cand{f, 1000 + shapeScore(f, kind, liveSpec)})
		} else if f.CR(kind) != nil {
			cands = append(cands, cand{f, shapeScore(f, kind, liveSpec)})
		}
	}
	if len(cands) == 0 {
		return nil, nil
	}
	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].score != cands[j].score {
			return cands[i].score > cands[j].score
		}
		if len(cands[i].f.CRs) != len(cands[j].f.CRs) {
			return len(cands[i].f.CRs) < len(cands[j].f.CRs)
		}
		return cands[i].f.File < cands[j].f.File
	})
	for _, c := range cands[1:] {
		alternates = append(alternates, c.f.File)
	}
	return cands[0].f, alternates
}

// shapeScore: fields both specs set, minus fields only one sets; a matching
// spec.type is worth ten fields.
func shapeScore(f *Fixture, kind string, liveSpec map[string]any) int {
	fs, _ := f.CR(kind)["spec"].(map[string]any)
	a, b := map[string]bool{}, map[string]bool{}
	fieldSet(fs, "", a)
	fieldSet(liveSpec, "", b)
	score := 0
	for k := range a {
		if b[k] {
			score += 2
		} else {
			score--
		}
	}
	for k := range b {
		if !a[k] {
			score--
		}
	}
	if t, _ := fs["type"].(string); t != "" && t == fmt.Sprint(liveSpec["type"]) {
		score += 20
	}
	return score
}

// fieldSet collects a spec's field paths (list indexes dropped).
func fieldSet(v any, prefix string, out map[string]bool) {
	switch x := v.(type) {
	case map[string]any:
		for k, e := range x {
			if k == "deviceRef" {
				continue
			}
			fieldSet(e, join(prefix, k), out)
		}
	case []any:
		for _, e := range x {
			fieldSet(e, prefix, out)
		}
	default:
		out[prefix] = true
	}
}

// containsToken reports whether s holds tok as a whole token: not part of a
// longer word or number ("vxlan-10100" holds "10100", "110100" doesn't).
func containsToken(s, tok string) bool { return tokenIndex(s, tok) >= 0 }

func tokenIndex(s, tok string) int {
	for i := 0; ; {
		j := strings.Index(s[i:], tok)
		if j < 0 {
			return -1
		}
		j += i
		before := j == 0 || !isWordByte(s[j-1])
		after := j+len(tok) == len(s) || !isWordByte(s[j+len(tok)])
		if before && after {
			return j
		}
		i = j + 1
	}
}

func replaceToken(s, tok, with string) string {
	if j := tokenIndex(s, tok); j >= 0 {
		return s[:j] + with + s[j+len(tok):]
	}
	return s
}

func isWordByte(b byte) bool {
	return b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z'
}

// NormPath drops list key values from a path, so the same leaf of fixtures
// with different example values compares equal.
func NormPath(p string) string {
	var b strings.Builder
	depth := 0
	for _, r := range p {
		switch {
		case r == '[':
			depth++
			b.WriteString("[*")
		case r == ']':
			depth--
			b.WriteRune(r)
		case depth == 0:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// DependencyPaths are the leaves (normalized) that the fixtures testing the
// other kinds of this fixture write: a leaf among them belongs to that kind
// (the BGP of a BGP peer), not to the one under test.
func (f *Fixture) DependencyPaths(all []*Fixture, kind string) map[string]string {
	deps := map[string]bool{}
	for _, k := range f.Kinds() {
		if !strings.EqualFold(k, kind) {
			deps[k] = true
		}
	}
	out := map[string]string{}
	for _, g := range all {
		if p := g.Primary(); deps[p] {
			applied, _ := g.Touched()
			for _, l := range applied {
				out[NormPath(l.Path)] = p
			}
		}
	}
	return out
}

// BoolDiff names the on/off fields of the tested resource whose live value
// differs from the fixture's: the leaves they control can't be mapped.
func BoolDiff(f *Fixture, kind string, liveSpec map[string]any) []string {
	fs, _ := f.CR(kind)["spec"].(map[string]any)
	a, b := map[string]bool{}, map[string]bool{}
	boolFields(fs, "", a)
	boolFields(liveSpec, "", b)
	var out []string
	for k, v := range b {
		if fv, ok := a[k]; ok && fv != v || !ok && v {
			out = append(out, k)
		}
	}
	for k, v := range a {
		if _, ok := b[k]; !ok && v {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func boolFields(v any, prefix string, out map[string]bool) {
	switch x := v.(type) {
	case map[string]any:
		for k, e := range x {
			boolFields(e, join(prefix, k), out)
		}
	case []any:
		for i, e := range x {
			boolFields(e, fmt.Sprintf("%s[%d]", prefix, i), out)
		}
	case bool:
		out[prefix] = x
	}
}

// ExtraValues are the live spec's values of fields the fixture's resource
// doesn't set (value -> field), also without a "/len" suffix ("239.1.0.1" for
// "239.1.0.1/32"), so a device value can be traced to the spec.
func ExtraValues(f *Fixture, kind string, liveSpec map[string]any) map[string]string {
	fs, _ := f.CR(kind)["spec"].(map[string]any)
	fv, lv := map[string]string{}, map[string]string{}
	specValues(fs, "", fv)
	specValues(liveSpec, "", lv)
	out := map[string]string{}
	for field, v := range lv {
		if _, ok := fv[field]; ok || len(v) < 3 || strings.HasPrefix(field, "deviceRef") {
			continue
		}
		out[v] = field
		if i := strings.LastIndex(v, "/"); i > 0 {
			out[v[:i]] = field
		}
	}
	return out
}
