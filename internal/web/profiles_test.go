package web

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/k8s"
)

func TestOldSettingsBecomeAProfile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CANOPY_CONFIG_DIR", dir)
	old := `{"kubeconfig": "/home/me/.kube/lab", "context": "kind-lab", "jumps": ["me@jump"]}`
	if err := os.WriteFile(filepath.Join(dir, "operator.json"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	c := readOpConfig()
	if c.Active != "kind-lab" || len(c.Profiles) != 1 || c.Profiles[0].Kubeconfig != "/home/me/.kube/lab" || c.Profiles[0].Jumps[0] != "me@jump" {
		t.Fatalf("converted = %+v", c)
	}
	// saving writes the new format, without the old top-level fields
	if err := writeOpSettings(readOpSettings()); err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	b, _ := os.ReadFile(filepath.Join(dir, "operator.json"))
	json.Unmarshal(b, &raw)
	if raw["kubeconfig"] != nil || raw["active"] != "kind-lab" {
		t.Fatalf("written = %s", b)
	}
	// a context that can't be a name gives "default"
	if c := normalize(opConfig{opSettings: opSettings{Context: "arn:aws:eks/x"}}); c.Active != defaultProfile {
		t.Fatalf("active = %q", c.Active)
	}
	// nothing saved: no profiles, the 'canopy ui' defaults apply
	if c := normalize(opConfig{}); c.Active != "" || len(c.Profiles) != 0 {
		t.Fatalf("empty = %+v", c)
	}
}

func TestOptsUseTheProfileAsked(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	s := &Server{OpDefaults: app.OperatorOptions{Jumps: []string{"canopy@127.0.0.1:2222"}}}
	// no profiles yet: the defaults, and no error
	if o := s.opts(app.OperatorOptions{}); o.ProfileErr != "" || len(o.Jumps) != 1 {
		t.Fatalf("no profiles: %+v", o)
	}
	err := writeOpConfig(opConfig{Active: "lab", Profiles: []opProfile{
		{Name: "lab", opSettings: opSettings{Kubeconfig: "lab.yaml"}},
		{Name: "prod-like", opSettings: opSettings{Kubeconfig: "other.yaml", Context: "c2", Direct: true}},
	}})
	if err != nil {
		t.Fatal(err)
	}
	// the active one, named on the result (sessions record it)
	if o := s.opts(app.OperatorOptions{}); o.Kubeconfig != "lab.yaml" || o.Profile != "lab" || len(o.Jumps) != 1 {
		t.Fatalf("active: %+v", o)
	}
	// another by name, whatever is active; its "direct" drops the default jump
	if o := s.opts(app.OperatorOptions{Profile: "prod-like"}); o.Kubeconfig != "other.yaml" || o.Context != "c2" || len(o.Jumps) != 0 {
		t.Fatalf("named: %+v", o)
	}
	// a profile that's gone: an error when a cluster is needed, never another cluster
	o := s.opts(app.OperatorOptions{Profile: "gone"})
	if o.ProfileErr == "" || o.Kubeconfig != "" {
		t.Fatalf("gone: %+v", o)
	}
	if _, err := (&app.Service{}).Operator(o); err == nil {
		t.Fatal("a missing profile reached a cluster")
	}
}

func TestProfileValidation(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	for _, c := range []opConfig{
		{Profiles: []opProfile{{Name: ""}}},
		{Profiles: []opProfile{{Name: "a:b"}}},
		{Profiles: []opProfile{{Name: "a/b"}}},
		{Profiles: []opProfile{{Name: " a"}}},
		{Profiles: []opProfile{{Name: "a"}, {Name: "a"}}},
		{Active: "b", Profiles: []opProfile{{Name: "a"}}},
	} {
		// an unknown Active is fixed by normalize, everything else refused
		if err := writeOpConfig(c); err == nil && c.Active == "" {
			t.Errorf("accepted %+v", c)
		}
	}
	if err := writeOpConfig(opConfig{Profiles: []opProfile{{Name: "AZ lab #2"}}}); err != nil {
		t.Fatal(err)
	}
}

func TestProfileEndpoints(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	s := &Server{token: testToken, audit: newAudit()}
	h := s.routes()
	call := func(method, url string, body any) (*httptest.ResponseRecorder, opConfig) {
		b, _ := json.Marshal(body)
		r := httptest.NewRequest(method, url, bytes.NewReader(b))
		r.Host = "127.0.0.1:8765"
		r.Header.Set("X-Canopy-Token", testToken)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		var c opConfig
		json.Unmarshal(w.Body.Bytes(), &c)
		return w, c
	}
	w, c := call("PUT", "/api/operator/settings", opConfig{Profiles: []opProfile{{Name: "one", opSettings: opSettings{Context: "c1"}}, {Name: "two"}}})
	if w.Code != 200 || c.Active != "one" || len(c.Profiles) != 2 {
		t.Fatalf("put = %d %s", w.Code, w.Body)
	}
	if w, c = call("POST", "/api/operator/profile", map[string]string{"name": "two"}); w.Code != 200 || c.Active != "two" {
		t.Fatalf("select = %d %s", w.Code, w.Body)
	}
	if readOpSettings().Context != "" {
		t.Fatal("the active profile didn't change")
	}
	if w, _ = call("POST", "/api/operator/profile", map[string]string{"name": "three"}); w.Code == 200 {
		t.Fatal("selected a profile that doesn't exist")
	}
	if w, _ = call("PUT", "/api/operator/settings", opConfig{Profiles: []opProfile{{Name: "x:y"}}}); w.Code == 200 {
		t.Fatal("saved a bad name")
	}
	if _, c = call("GET", "/api/operator/settings", nil); c.Active != "two" {
		t.Fatalf("get = %+v", c)
	}
}

func TestReadOnlyClusterRefusesWrites(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	if err := writeOpConfig(opConfig{Active: "lab", Profiles: []opProfile{
		{Name: "lab"}, {Name: "shared", opSettings: opSettings{ReadOnly: true}},
	}}); err != nil {
		t.Fatal(err)
	}
	s := &Server{token: testToken, audit: newAudit()}
	if err := s.writable(app.OperatorOptions{Profile: "lab"}); err != nil {
		t.Fatalf("lab: %v", err)
	}
	if err := s.writable(app.OperatorOptions{Profile: "shared"}); err == nil {
		t.Fatal("a read-only cluster accepted a write")
	}
	// every writing endpoint refuses before touching the cluster
	h := s.routes()
	opts := map[string]any{"profile": "shared"}
	ref := map[string]any{"kind": "Interface", "namespace": "lab", "name": "eth1"}
	for _, c := range []struct {
		url  string
		body map[string]any
	}{
		{"/api/operator/pause", map[string]any{"options": opts, "kind": "Device", "namespace": "lab", "name": "leaf1", "paused": true}},
		{"/api/operator/apply", map[string]any{"options": opts, "namespace": "lab", "device": "leaf1", "yaml": "x: 1"}},
		{"/api/operator/remove", map[string]any{"options": opts, "namespace": "lab", "yaml": "x: 1"}},
		{"/api/operator/object/update", map[string]any{"options": opts, "ref": ref, "spec": "a: 1"}},
		{"/api/operator/object/patch", map[string]any{"options": opts, "ref": ref, "fields": map[string]any{"a": 1}}},
		{"/api/operator/object/delete", map[string]any{"options": opts, "ref": ref}},
		{"/api/operator/object/pause", map[string]any{"options": opts, "ref": ref, "paused": true}},
	} {
		b, _ := json.Marshal(c.body)
		r := httptest.NewRequest("POST", c.url, bytes.NewReader(b))
		r.Host = "127.0.0.1:8765"
		r.Header.Set("X-Canopy-Token", testToken)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		var got struct{ Error struct{ Code string } }
		json.Unmarshal(w.Body.Bytes(), &got)
		if got.Error.Code != CodeReadOnly {
			t.Errorf("%s: %d %s", c.url, w.Code, w.Body)
		}
	}
}

func TestProbeTellsWhichContextsHaveDevices(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	old := hasDevices
	defer func() { hasDevices = old }()
	var mu sync.Mutex
	seen := map[string]string{}
	hasDevices = func(o k8s.Options) (bool, error) {
		mu.Lock()
		seen[o.Context] = o.Kubeconfig
		mu.Unlock()
		switch o.Context {
		case "shoot":
			return true, nil
		case "down":
			return false, errors.New("unreachable")
		}
		return false, nil
	}
	s := &Server{token: testToken, audit: newAudit(), OpDefaults: app.OperatorOptions{Options: k8s.Options{Kubeconfig: "/start.yaml"}}}
	h := s.routes()
	post := func(body any) *httptest.ResponseRecorder {
		b, _ := json.Marshal(body)
		r := httptest.NewRequest("POST", "/api/operator/probe", bytes.NewReader(b))
		r.Host = "127.0.0.1:8765"
		r.Header.Set("X-Canopy-Token", testToken)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	w := post(map[string]any{"contexts": []string{"seed", "shoot", "down"}})
	var got []probeResult
	if json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got) != 3 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if got[0].Devices || !got[1].Devices || got[1].Context != "shoot" || got[2].Error == "" {
		t.Fatalf("results = %+v", got)
	}
	// no kubeconfig given: the one Canopy was started with
	if seen["shoot"] != "/start.yaml" {
		t.Fatalf("kubeconfig = %q", seen["shoot"])
	}
	many := make([]string, maxProbe+1)
	if w := post(map[string]any{"contexts": many}); w.Code == 200 {
		t.Fatal("too many contexts accepted")
	}
}
