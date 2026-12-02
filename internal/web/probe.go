package web

import (
	"net/http"
	"sync"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/k8s"
)

// A kubeconfig can hold hundreds of contexts, few of them clusters with
// network-operator. opProbe tells which of the given contexts serve its
// Devices: one discovery request each, nothing else is read, and none of
// it touches the cluster Canopy shows.

// maxProbe is the most contexts one request checks; the page asks in chunks
// to show progress.
const maxProbe = 50

// probeParallel is how many contexts are checked at once.
var probeParallel = maxProbe // a chunk's contexts are different clusters: all at once

// hasDevices is k8s.HasDevices (a test replaces it).
var hasDevices = k8s.HasDevices

type probeResult struct {
	Context string `json:"context"`
	Devices bool   `json:"devices"`
	Error   string `json:"error,omitempty"`
}

// opProbeLogins tries, at once, every distinct login the contexts use, before
// the contexts are checked (up to maxLogins contexts' worth: the page sends
// them all).
func (s *Server) opProbeLogins(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Kubeconfig string   `json:"kubeconfig"`
		Contexts   []string `json:"contexts"`
	}
	if err := decode(r, &req); err != nil {
		writeErr(w, err, 0)
		return
	}
	if len(req.Contexts) > maxLogins {
		req.Contexts = req.Contexts[:maxLogins]
	}
	kc := s.opts(app.OperatorOptions{Options: k8s.Options{Kubeconfig: req.Kubeconfig}, Profile: ":new"}).Kubeconfig
	n, failed := tryLogins(kc, req.Contexts)
	writeJSON(w, map[string]int{"logins": n, "failed": failed})
}

// maxLogins bounds the contexts one login warm-up looks at.
const maxLogins = 5000

// tryLogins is k8s.TryLogins (a test replaces it).
var tryLogins = k8s.TryLogins

// opLoginRetry forgets failed cluster logins, so the next request tries
// again (the user signed in from a terminal and pressed reload).
func (s *Server) opLoginRetry(w http.ResponseWriter, _ *http.Request) {
	k8s.ForgetLoginFailures()
	writeJSON(w, map[string]bool{"ok": true})
}

func (s *Server) opProbe(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Kubeconfig string   `json:"kubeconfig"`
		Contexts   []string `json:"contexts"`
	}
	if err := decode(r, &req); err != nil {
		writeErr(w, err, 0)
		return
	}
	if len(req.Contexts) > maxProbe {
		writeErr(w, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "at most %d contexts at a time", maxProbe), 0)
		return
	}
	// an empty kubeconfig is the one Canopy was started with, as for a new
	// cluster in the settings
	kc := s.opts(app.OperatorOptions{Options: k8s.Options{Kubeconfig: req.Kubeconfig}, Profile: ":new"}).Kubeconfig
	out := make([]probeResult, len(req.Contexts))
	sem := make(chan struct{}, probeParallel)
	var wg sync.WaitGroup
	for i, c := range req.Contexts {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			ok, err := hasDevices(k8s.Options{Kubeconfig: kc, Context: c})
			out[i] = probeResult{Context: c, Devices: ok}
			if err != nil {
				out[i].Error = apperr.As(err).Error()
			}
		}()
	}
	wg.Wait()
	writeJSON(w, out)
}
