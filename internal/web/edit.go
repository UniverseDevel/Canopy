package web

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/k8s"
	"gopkg.in/yaml.v3"
)

// Controls from the Topology view: edit an object's spec, set a field (admin
// state), pause or resume, delete. Each takes dryRun: the server runs the
// change through validation and the operator's webhooks without storing it.
// The UI always dry-runs first and shows what would change.

type editReq struct {
	opReq
	Ref             k8s.ObjectRef  `json:"ref"`
	ResourceVersion string         `json:"resourceVersion,omitempty"`
	Spec            string         `json:"spec,omitempty"`   // YAML, for update
	Fields          map[string]any `json:"fields,omitempty"` // for patch
	Paused          bool           `json:"paused,omitempty"`
	DryRun          bool           `json:"dryRun"`
}

type editResp struct {
	*k8s.EditResult
	SpecYAML string `json:"specYaml,omitempty"`
}

func (s *Server) editClient(w http.ResponseWriter, r *http.Request) (*k8s.Client, *editReq) {
	var req editReq
	if err := decode(r, &req); err != nil {
		writeErr(w, err, 0)
		return nil, nil
	}
	if req.Ref.Kind == "" || req.Ref.Name == "" || req.Ref.Namespace == "" {
		writeErr(w, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "kind, namespace and name are required"), 0)
		return nil, nil
	}
	// a server-side dry run changes nothing; pause has none
	if !req.DryRun {
		if err := s.writable(req.Options); err != nil {
			writeErr(w, err, 0)
			return nil, nil
		}
	}
	cl, err := s.svc.Operator(s.opts(req.Options))
	if err != nil {
		writeErr(w, err, 0)
		return nil, nil
	}
	return cl, &req
}

func specYAML(spec map[string]any) string {
	var buf bytes.Buffer
	enc := yaml.NewEncoder(&buf)
	enc.SetIndent(2)
	enc.Encode(spec)
	enc.Close()
	return buf.String()
}

// opObjGet returns an object's spec as YAML, with the resourceVersion an edit
// must start from.
func (s *Server) opObjGet(w http.ResponseWriter, r *http.Request) {
	cl, req := s.editClient(w, r)
	if req == nil {
		return
	}
	spec, rv, err := cl.GetSpec(r.Context(), req.Ref)
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	writeJSON(w, map[string]any{"spec": specYAML(spec), "resourceVersion": rv})
}

func (s *Server) opObjUpdate(w http.ResponseWriter, r *http.Request) {
	cl, req := s.editClient(w, r)
	if req == nil {
		return
	}
	var spec map[string]any
	if err := yaml.Unmarshal([]byte(req.Spec), &spec); err != nil {
		writeErr(w, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "spec YAML: %v", err), 0)
		return
	}
	if spec == nil {
		writeErr(w, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "the spec is empty"), 0)
		return
	}
	start := time.Now()
	res, err := cl.UpdateSpec(r.Context(), req.Ref, req.ResourceVersion, spec, req.DryRun)
	cmd := "kubectl edit " + kubeKind(req.Ref) + " " + req.Ref.Name + " -n " + req.Ref.Namespace
	s.auditEdit("update", req, res, err, start, map[string]string{"bash": cmd, "powershell": cmd})
	s.editDone(w, res, err)
}

func (s *Server) opObjPatch(w http.ResponseWriter, r *http.Request) {
	cl, req := s.editClient(w, r)
	if req == nil {
		return
	}
	if len(req.Fields) == 0 {
		writeErr(w, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "no fields to set"), 0)
		return
	}
	start := time.Now()
	res, err := cl.PatchSpec(r.Context(), req.Ref, req.Fields, req.DryRun)
	p, _ := json.Marshal(map[string]any{"spec": req.Fields})
	base := "kubectl patch " + kubeKind(req.Ref) + " " + req.Ref.Name + " -n " + req.Ref.Namespace + " --type merge -p "
	s.auditEdit("patch", req, res, err, start, map[string]string{"bash": base + "'" + string(p) + "'", "powershell": base + "'" + strings.ReplaceAll(string(p), `"`, `\"`) + "'"})
	s.editDone(w, res, err)
}

func (s *Server) opObjDelete(w http.ResponseWriter, r *http.Request) {
	cl, req := s.editClient(w, r)
	if req == nil {
		return
	}
	start := time.Now()
	err := cl.DeleteNamed(r.Context(), req.Ref, req.DryRun)
	cmd := "kubectl delete " + kubeKind(req.Ref) + " " + req.Ref.Name + " -n " + req.Ref.Namespace
	if req.DryRun {
		cmd += " --dry-run=server"
	}
	s.auditEdit("delete", req, nil, err, start, map[string]string{"bash": cmd, "powershell": cmd})
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	writeJSON(w, map[string]any{"deleted": !req.DryRun, "dryRun": req.DryRun})
}

func (s *Server) opObjPause(w http.ResponseWriter, r *http.Request) {
	cl, req := s.editClient(w, r)
	if req == nil {
		return
	}
	start := time.Now()
	err := cl.SetPausedRef(r.Context(), req.Ref, req.Paused)
	act := "resume"
	if req.Paused {
		act = "pause"
	}
	group, _ := cl.Group()
	if b := k8s.BaseGroup(req.Ref.Group); b != "" {
		group = b
	}
	cmd := kubectlPause(group, kubeKind(req.Ref), req.Ref.Namespace, req.Ref.Name, req.Paused)
	s.audit.add(AuditEntry{Action: act, Summary: req.Ref.String(), OK: err == nil, Error: errString(err), Ms: time.Since(start).Milliseconds(),
		Command: map[string]string{"bash": cmd, "powershell": cmd}})
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	writeJSON(w, map[string]any{"paused": req.Paused})
}

func (s *Server) auditEdit(action string, req *editReq, res *k8s.EditResult, err error, start time.Time, cmd map[string]string) {
	sum := req.Ref.String()
	if req.DryRun {
		action += " (dry run)"
	}
	if res != nil {
		sum += ": " + plural(len(res.Changes), "change")
	}
	s.audit.add(AuditEntry{Action: action, Summary: sum, OK: err == nil, Error: errString(err), Ms: time.Since(start).Milliseconds(), Command: cmd})
}

func (s *Server) editDone(w http.ResponseWriter, res *k8s.EditResult, err error) {
	if err != nil {
		writeErr(w, err, 0)
		return
	}
	writeJSON(w, editResp{EditResult: res, SpecYAML: specYAML(res.Spec)})
}

// kubeKind is the kind as kubectl names it unambiguously: kind.group.
func kubeKind(ref k8s.ObjectRef) string {
	if ref.Group == "" {
		return strings.ToLower(ref.Kind)
	}
	return strings.ToLower(ref.Kind) + "." + ref.Group
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return strconv.Itoa(n) + " " + word + "s"
}
