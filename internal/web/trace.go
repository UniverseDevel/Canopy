package web

import (
	"net/http"
	"time"

	"github.com/UniverseDevel/Canopy/internal/topology"
)

// opTrace traces a frame on an overlay segment between two ports, computed
// from the cluster's objects (Topology phase 6a). It contacts no device.
func (s *Server) opTrace(w http.ResponseWriter, r *http.Request) {
	var req struct {
		opReq
		VNI  int64             `json:"vni"`
		From topology.TraceEnd `json:"from"`
		To   topology.TraceEnd `json:"to"`
	}
	if err := decode(r, &req); err != nil {
		writeErr(w, err, 0)
		return
	}
	cl, err := s.svc.Operator(s.opts(req.Options))
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	wt, err := cl.WatchObjects(r.Context(), req.Namespace)
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	objs, kinds, _ := wt.Objects()
	g := topology.Build(objs, kinds)
	writeJSON(w, map[string]any{"trace": g.TraceFrame(req.VNI, req.From, req.To), "time": time.Now().UTC()})
}
