package web

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"

	"github.com/UniverseDevel/Canopy/internal/apperr"
)

// The cluster settings of the network-operator workspace (kubeconfig, context,
// SSH jump hosts and key to reach device addresses), kept in Canopy's config
// folder so they survive restarts: the UI gets a new port on every start, and
// the browser keeps its storage per port. Requests may still override them,
// and 'canopy ui --kubeconfig ...' gives the defaults under them.
//
// There may be several clusters, each a named profile; one is active. The
// profile's name identifies the cluster everywhere (requests, device keys,
// the browser's saved view), so a later version can show several at once.

type opSettings struct {
	Kubeconfig    string   `json:"kubeconfig,omitempty"`
	Context       string   `json:"context,omitempty"`
	Jumps         []string `json:"jumps,omitempty"`
	IdentityFiles []string `json:"identityFiles,omitempty"`
	// Direct: reach devices without a jump host, even when 'canopy ui' was
	// started with --operator-jump (an empty Jumps falls back to that).
	Direct bool `json:"direct,omitempty"`
	// ReadOnly: Canopy changes nothing on this cluster or its devices (a
	// shared or production cluster); the server refuses every write.
	ReadOnly bool `json:"readOnly,omitempty"`
	// Group: network-operator's API group on this cluster; empty: detected
	// (wireapi.dev, or networking.metal.ironcore.dev before the move).
	Group string `json:"group,omitempty"`
}

// opProfile is one cluster.
type opProfile struct {
	Name string `json:"name"`
	opSettings
}

// opConfig is operator.json. The fields of opSettings at the top level are
// the format before profiles; they become the first profile when read.
type opConfig struct {
	Active   string      `json:"active,omitempty"`
	Profiles []opProfile `json:"profiles,omitempty"`
	opSettings
}

// defaultProfile names the profile made from settings without a name.
const defaultProfile = "default"

var opSettingsMu sync.Mutex

func opSettingsFile() string {
	dir := os.Getenv("CANOPY_CONFIG_DIR")
	if dir == "" {
		base, err := os.UserConfigDir()
		if err != nil {
			base = "."
		}
		dir = filepath.Join(base, "canopy")
	}
	return filepath.Join(dir, "operator.json")
}

// validProfileName: a name shows in the UI and goes into keys separated by
// ":" and "/".
func validProfileName(n string) error {
	if strings.TrimSpace(n) != n || n == "" || len([]rune(n)) > 64 || strings.ContainsAny(n, ":/") ||
		strings.IndexFunc(n, unicode.IsControl) >= 0 {
		return apperr.New(apperr.ClassUsage, apperr.CodeUsage, "cluster name %q: 1 to 64 characters, without \":\", \"/\" or spaces at the ends", n)
	}
	return nil
}

// readOpConfig reads operator.json, converting the format before profiles,
// with Active always naming a profile when there is one.
func readOpConfig() opConfig {
	opSettingsMu.Lock()
	defer opSettingsMu.Unlock()
	return readOpConfigLocked()
}

func readOpConfigLocked() opConfig {
	var c opConfig
	if b, err := os.ReadFile(opSettingsFile()); err == nil {
		json.Unmarshal(b, &c)
	}
	return normalize(c)
}

func normalize(c opConfig) opConfig {
	if len(c.Profiles) == 0 && !emptySettings(c.opSettings) {
		name := c.Context
		if validProfileName(name) != nil {
			name = defaultProfile
		}
		c.Profiles = []opProfile{{Name: name, opSettings: c.opSettings}}
	}
	c.opSettings = opSettings{}
	if len(c.Profiles) > 0 && c.profile(c.Active) < 0 {
		c.Active = c.Profiles[0].Name
	}
	if len(c.Profiles) == 0 {
		c.Active = ""
	}
	return c
}

func emptySettings(o opSettings) bool {
	return o.Kubeconfig == "" && o.Context == "" && len(o.Jumps) == 0 && len(o.IdentityFiles) == 0 && !o.Direct && !o.ReadOnly && o.Group == ""
}

func (c opConfig) profile(name string) int {
	for i, p := range c.Profiles {
		if p.Name == name {
			return i
		}
	}
	return -1
}

func (c opConfig) validate() error {
	seen := map[string]bool{}
	for _, p := range c.Profiles {
		if err := validProfileName(p.Name); err != nil {
			return err
		}
		if seen[p.Name] {
			return apperr.New(apperr.ClassUsage, apperr.CodeUsage, "two clusters are named %q", p.Name)
		}
		seen[p.Name] = true
	}
	if c.Active != "" && !seen[c.Active] {
		return apperr.New(apperr.ClassUsage, apperr.CodeUsage, "no cluster named %q", c.Active)
	}
	return nil
}

func writeOpConfigLocked(c opConfig) error {
	c = normalize(c)
	if err := c.validate(); err != nil {
		return err
	}
	p := opSettingsFile()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return apperr.Wrap(apperr.ClassUsage, apperr.CodeUsage, err)
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	if err := os.WriteFile(p, b, 0o600); err != nil {
		return apperr.Wrap(apperr.ClassUsage, apperr.CodeUsage, err)
	}
	return nil
}

func writeOpConfig(c opConfig) error {
	opSettingsMu.Lock()
	defer opSettingsMu.Unlock()
	return writeOpConfigLocked(c)
}

// profileSettings returns a profile's settings ("" for the active one) and its
// name; ok is false when there is no such profile. No profiles at all is the
// same as one empty profile: the 'canopy ui' defaults apply.
func profileSettings(name string) (opSettings, string, bool) {
	c := readOpConfig()
	if name == "" {
		name = c.Active
	}
	if i := c.profile(name); i >= 0 {
		return c.Profiles[i].opSettings, name, true
	}
	return opSettings{}, name, name == "" && len(c.Profiles) == 0
}

// readOpSettings returns the active profile's settings.
func readOpSettings() opSettings {
	o, _, _ := profileSettings("")
	return o
}

// writeOpSettings replaces the active profile's settings (making a profile
// when there is none).
func writeOpSettings(o opSettings) error {
	opSettingsMu.Lock()
	defer opSettingsMu.Unlock()
	c := readOpConfigLocked()
	if i := c.profile(c.Active); i >= 0 {
		c.Profiles[i].opSettings = o
	} else {
		c.Profiles = []opProfile{{Name: defaultProfile, opSettings: o}}
		c.Active = defaultProfile
	}
	return writeOpConfigLocked(c)
}

func (s *Server) opSettingsGet(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, readOpConfig())
}

// opSettingsPut replaces every profile and the choice of the active one.
func (s *Server) opSettingsPut(w http.ResponseWriter, r *http.Request) {
	var c opConfig
	if err := decode(r, &c); err != nil {
		writeErr(w, err, 0)
		return
	}
	if err := writeOpConfig(c); err != nil {
		writeErr(w, err, 0)
		return
	}
	writeJSON(w, readOpConfig())
}

// opProfileSelect makes another profile the active one.
func (s *Server) opProfileSelect(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Name string `json:"name"`
	}
	if err := decode(r, &req); err != nil {
		writeErr(w, err, 0)
		return
	}
	opSettingsMu.Lock()
	c := readOpConfigLocked()
	if c.profile(req.Name) < 0 {
		opSettingsMu.Unlock()
		writeErr(w, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "no cluster named %q", req.Name), 0)
		return
	}
	c.Active = req.Name
	err := writeOpConfigLocked(c)
	opSettingsMu.Unlock()
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	writeJSON(w, readOpConfig())
}
