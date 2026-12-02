package web

import (
	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/apperr"
)

// CodeReadOnly: a change refused because its cluster profile is read-only.
const CodeReadOnly = "read_only"

// writable refuses a change to a cluster, or to a device of a cluster, whose
// profile is marked read-only. Every handler that writes calls it, so the UI
// can't get around it.
func (s *Server) writable(o app.OperatorOptions) error {
	st, name, ok := profileSettings(o.Profile)
	if !ok || !st.ReadOnly {
		return nil
	}
	return apperr.New(apperr.ClassUsage, CodeReadOnly, "the cluster %s is read-only in Canopy: nothing is changed on it or its devices", name).
		WithHint("untick Read-only in the cluster's settings (⚙ in NetOp) to allow changes")
}
