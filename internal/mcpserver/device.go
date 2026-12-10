package mcpserver

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/UniverseDevel/Canopy/internal/app"
	"github.com/UniverseDevel/Canopy/internal/apperr"
	"github.com/UniverseDevel/Canopy/internal/live"
	"github.com/UniverseDevel/Canopy/internal/schema"
	"github.com/UniverseDevel/Canopy/internal/secrets"
)

// TargetIn picks a device: a saved connection, or a cluster's Device
// (reached the way the operator reaches it, with its Secret).
type TargetIn struct {
	Connection string `json:"connection,omitempty" jsonschema:"a saved connection's name (see connections)"`
	Cluster    string `json:"cluster,omitempty" jsonschema:"with device: a saved cluster's name; empty: the active one"`
	Device     string `json:"device,omitempty" jsonschema:"a cluster's Device (name or namespace/name), reached with the operator's credentials"`
}

// session opens (or reuses) a gNMI session to the target.
func (s *Server) session(ctx context.Context, t TargetIn) (string, error) {
	switch {
	case t.Connection != "" && t.Device != "":
		return "", apperr.New(apperr.ClassUsage, apperr.CodeUsage, "give connection or device, not both")
	case t.Device != "":
		ns, name := splitName(t.Device, "")
		return s.deviceSession(ctx, ClusterIn{Cluster: t.Cluster}, ns, name)
	case t.Connection != "":
		key := "conn:" + t.Connection
		if id := s.reuse(key); id != "" {
			return id, nil
		}
		p, err := s.svc.Presets.Get(t.Connection)
		if err != nil {
			return "", err
		}
		sess, err := s.svc.Connect(ctx, app.TargetFrom(p))
		if err != nil {
			return "", err
		}
		s.keep(key, sess.ID)
		return sess.ID, nil
	}
	return "", apperr.New(apperr.ClassUsage, apperr.CodeUsage, "give connection (a saved connection) or device (a cluster's Device)")
}

func (s *Server) deviceSession(ctx context.Context, c ClusterIn, ns, name string) (string, error) {
	o := s.clusterOpts(c)
	key := "dev:" + o.Profile + ":" + ns + "/" + name
	if id := s.reuse(key); id != "" {
		return id, nil
	}
	sess, err := s.svc.ConnectDevice(ctx, o, ns, name, app.Target{})
	if err != nil {
		return "", err
	}
	s.keep(key, sess.ID)
	return sess.ID, nil
}

func (s *Server) reuse(key string) string {
	s.mu.Lock()
	id := s.sessions[key]
	s.mu.Unlock()
	if id == "" {
		return ""
	}
	if _, err := s.svc.Session(id); err != nil {
		return ""
	}
	return id
}

func (s *Server) keep(key, id string) {
	s.mu.Lock()
	s.sessions[key] = id
	s.mu.Unlock()
}

func (s *Server) deviceTools() {
	add(s, "connections", "Saved connections", "The saved device connections (Canopy's presets): name, address, user, jump hosts, model set, whether a password is stored. Passwords are never shown.",
		func(context.Context, struct{}) (any, error) {
			list, err := s.svc.Presets.List()
			if err != nil {
				return nil, err
			}
			type row struct {
				Name           string   `json:"name"`
				Address        string   `json:"address"`
				Username       string   `json:"username,omitempty"`
				Jumps          []string `json:"jumps,omitempty"`
				Models         string   `json:"models,omitempty"`
				Tags           []string `json:"tags,omitempty"`
				PasswordStored string   `json:"passwordStored,omitempty"`
			}
			out := []row{}
			for _, c := range list {
				_, where := secrets.Lookup(c.Name, c.Source)
				out = append(out, row{Name: c.Name, Address: c.Address, Username: c.Username, Jumps: c.Jumps, Models: c.Models, Tags: c.Tags, PasswordStored: where})
			}
			return out, nil
		})

	type capsIn struct {
		TargetIn
		Models bool `json:"models,omitempty" jsonschema:"also list every model the device announces"`
	}
	add(s, "capabilities", "Capabilities", "Connects to a device (read-only) and returns its gNMI version, encodings and the YANG models it announces.",
		func(ctx context.Context, in capsIn) (any, error) {
			id, err := s.session(ctx, in.TargetIn)
			if err != nil {
				return nil, err
			}
			sess, err := s.svc.Session(id)
			if err != nil {
				return nil, err
			}
			c := sess.Capabilities
			var b strings.Builder
			fmt.Fprintf(&b, "%s (%s): gNMI %s, encodings %s, %d models, default encoding %s\n", sess.Label, sess.Address, c.GNMIVersion, strings.Join(c.Encodings, ","), len(c.Models), sess.Encoding)
			if in.Models {
				for _, m := range c.Models {
					fmt.Fprintf(&b, "%s %s %s\n", m.Name, m.Organization, m.Version)
				}
			}
			return b.String(), nil
		})

	type getIn struct {
		TargetIn
		Paths    []string `json:"paths" jsonschema:"gNMI paths to read, e.g. /interfaces/interface[name=ethernet-1/1]/state"`
		Type     string   `json:"type,omitempty" jsonschema:"all (default), config, state or operational"`
		Encoding string   `json:"encoding,omitempty" jsonschema:"json_ietf, json, ...; empty: the device's preferred one"`
		Format   string   `json:"format,omitempty" jsonschema:"flat (default): one path = value per line; json: the data as a tree"`
	}
	add(s, "get", "gNMI Get", "Reads paths from a device with a gNMI Get (read-only). The answer is capped; read narrower paths when it is cut.",
		func(ctx context.Context, in getIn) (any, error) {
			if len(in.Paths) == 0 {
				return nil, apperr.New(apperr.ClassUsage, apperr.CodeUsage, "give at least one path")
			}
			id, err := s.session(ctx, in.TargetIn)
			if err != nil {
				return nil, err
			}
			res, err := s.svc.Get(ctx, id, live.GetRequest{Paths: in.Paths, Type: in.Type, Encoding: in.Encoding})
			if err != nil {
				return nil, err
			}
			head := fmt.Sprintf("%d leaves, %d bytes, %s, %d ms\n", res.LeafCount, res.SizeBytes, res.Encoding, res.ElapsedMs)
			if res.Empty {
				return head + "no data at these paths", nil
			}
			if in.Format == "json" {
				b, _ := json.Marshal(res.Data)
				return head + string(b), nil
			}
			var b strings.Builder
			b.WriteString(head)
			for _, u := range res.Flat {
				v, _ := json.Marshal(u.Value)
				fmt.Fprintf(&b, "%s = %s\n", u.Path, v)
			}
			return b.String(), nil
		})

	type loadIn struct {
		TargetIn
		Source  string `json:"source,omitempty" jsonschema:"a model source (srlinux, nxos, iosxr, iosxe, openconfig, junos, huawei, sros, eos); with version"`
		Version string `json:"version,omitempty" jsonschema:"the source's release, e.g. v26.7.1"`
	}
	add(s, "schema_load", "Load YANG models", "Makes a YANG model set the current schema for schema_search and schema_node: a source and version (downloaded from GitHub once, then cached), or the set matching a device (connection or device given).",
		func(ctx context.Context, in loadIn) (any, error) {
			var res *app.ModelResult
			var err error
			if in.Source != "" {
				res, err = s.svc.LoadModels(ctx, in.Source, in.Version, nil)
			} else {
				var id string
				if id, err = s.session(ctx, in.TargetIn); err != nil {
					return nil, err
				}
				res, err = s.svc.AutoModels(ctx, id, nil)
			}
			if err != nil {
				return nil, err
			}
			return res, nil
		})

	type searchIn struct {
		Query string `json:"query" jsonschema:"a node name, or a path fragment with /"`
		Limit int    `json:"limit,omitempty" jsonschema:"at most this many nodes (default 50)"`
	}
	add(s, "schema_search", "Search the schema", "Finds nodes in the loaded YANG models (see schema_load) whose name, or path when the query has a /, contains the query.",
		func(_ context.Context, in searchIn) (any, error) {
			t, err := s.svc.Tree()
			if err != nil {
				return nil, err
			}
			limit := in.Limit
			if limit <= 0 {
				limit = 50
			}
			var b strings.Builder
			for _, r := range t.Search(in.Query, limit) {
				b.WriteString(nodeLine(r.Node) + "\n")
			}
			if b.Len() == 0 {
				return "no nodes match", nil
			}
			return b.String(), nil
		})

	type nodeIn struct {
		Path string `json:"path" jsonschema:"a data path, e.g. /interface/subinterface/ipv4/address"`
	}
	add(s, "schema_node", "Schema node", "One node of the loaded YANG models: kind, type, config or state, keys, description and its children.",
		func(_ context.Context, in nodeIn) (any, error) {
			t, err := s.svc.Tree()
			if err != nil {
				return nil, err
			}
			n := t.FindPath(in.Path)
			if n == nil {
				return nil, apperr.New(apperr.ClassSchema, apperr.CodeNotFound, "%s is not in the loaded models", in.Path)
			}
			var b strings.Builder
			b.WriteString(nodeLine(n) + "\n")
			if n.Description != "" {
				b.WriteString(short(n.Description, 1500) + "\n")
			}
			kids := t.Children(n.ID)
			sort.Slice(kids, func(i, j int) bool { return kids[i].Name < kids[j].Name })
			for _, k := range kids {
				b.WriteString("  " + nodeLine(k) + "\n")
			}
			return b.String(), nil
		})
}

func nodeLine(n *schema.Node) string {
	cfg := "state"
	if n.Config {
		cfg = "config"
	}
	s := fmt.Sprintf("%s (%s, %s, %s)", n.Path, n.Kind, cfg, n.Module)
	if len(n.Keys) > 0 {
		s += " keys " + strings.Join(n.Keys, ",")
	}
	if n.Type != nil {
		if b, err := json.Marshal(n.Type); err == nil {
			s += " type " + string(b)
		}
	}
	return s
}
