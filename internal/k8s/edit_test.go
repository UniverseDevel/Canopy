package k8s

import (
	"testing"

	"gopkg.in/yaml.v3"
)

func TestDiff(t *testing.T) {
	old := map[string]any{"adminState": "Up", "mtu": int64(9216), "ipv4": map[string]any{"addresses": []any{"10.0.0.1/31"}}, "description": "x"}
	var edited map[string]any
	if err := yaml.Unmarshal([]byte("adminState: Down\nmtu: 9216\nipv4:\n  addresses: [10.0.0.3/31]\nname: eth1/1\n"), &edited); err != nil {
		t.Fatal(err)
	}
	got := map[string]Change{}
	for _, c := range Diff(old, normalize(edited)) {
		got[c.Path] = c
	}
	want := map[string]Change{
		"spec.adminState":     {Path: "spec.adminState", Old: "Up", New: "Down"},
		"spec.ipv4.addresses": {Path: "spec.ipv4.addresses", Old: `["10.0.0.1/31"]`, New: `["10.0.0.3/31"]`},
		"spec.name":           {Path: "spec.name", New: "eth1/1"},
		"spec.description":    {Path: "spec.description", Old: "x"},
	}
	if len(got) != len(want) {
		t.Errorf("changes = %+v", got)
	}
	for p, w := range want {
		if got[p] != w {
			t.Errorf("%s = %+v, want %+v", p, got[p], w)
		}
	}
	// mtu: YAML's int and the stored int64 compare equal
	if _, ok := got["spec.mtu"]; ok {
		t.Error("mtu reported as changed")
	}
}

func TestNormalize(t *testing.T) {
	n := normalize(map[string]any{"a": 1, "b": 2.5, "c": float64(3), "d": []any{map[string]any{"e": 4}}})
	if _, ok := n["a"].(int64); !ok {
		t.Errorf("a = %T", n["a"])
	}
	if _, ok := n["b"].(float64); !ok {
		t.Errorf("b = %T", n["b"])
	}
	if _, ok := n["c"].(int64); !ok {
		t.Errorf("c = %T", n["c"])
	}
	if e := n["d"].([]any)[0].(map[string]any)["e"]; e != int64(4) {
		t.Errorf("e = %#v", e)
	}
}
