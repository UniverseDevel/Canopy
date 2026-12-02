package k8s

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// A kubeconfig may sign in through an exec credential plugin (kubelogin, a
// cloud CLI). client-go runs it without a time limit and sends what it prints
// to Canopy's stderr: when the login has expired and the plugin waits for a
// browser sign-in that never comes (a service, WSL without a browser), every
// request to the cluster hangs and the reason is only in a log. So Canopy runs
// the plugin itself, with a time limit, and turns a failed login into an error
// that says how to sign in again.

// loginTimeout is how long the plugin may take; signing in with a cached or
// refreshable token takes a second or two.
var loginTimeout = 20 * time.Second

// loginRetry: after a failed login, requests fail at once for this long
// instead of each starting the plugin (and maybe a browser flow) again.
var loginRetry = 30 * time.Second

// LoginError is a failed exec-plugin login.
type LoginError struct {
	Context    string
	Kubeconfig string
	Plugin     string // the plugin's file name
	TimedOut   bool
	URL        string // a sign-in address the plugin printed (kubelogin's http://localhost:8000/)
	Detail     string // the end of what the plugin printed, when it failed
}

func (e *LoginError) Error() string {
	ctx := e.Context
	if ctx == "" {
		ctx = "(current)"
	}
	if e.TimedOut {
		s := fmt.Sprintf("signing in to context %s needs a new login: its plugin %s waited for a browser sign-in for %s", ctx, e.Plugin, loginTimeout)
		if e.URL != "" {
			s += " (at " + e.URL + ")"
		}
		return s
	}
	s := fmt.Sprintf("signing in to context %s failed: its plugin %s", ctx, e.Plugin)
	if e.Detail != "" {
		return s + ": " + e.Detail
	}
	return s + " failed"
}

// loginErr is the apperr for a LoginError, with the way to sign in again.
func loginErr(e *LoginError) error {
	cmd := "kubectl"
	if e.Kubeconfig != "" {
		cmd += " --kubeconfig " + e.Kubeconfig
	}
	if e.Context != "" {
		cmd += " --context " + e.Context
	}
	cmd += " get ns"
	return apperr.Wrap(apperr.ClassConnection, apperr.CodeAuth, e).
		WithHint("sign in from a terminal on this computer (in WSL when Canopy runs there): " + cmd + ", then reload")
}

type failure struct {
	err error
	at  time.Time
}

var recentFails sync.Map // login key -> failure

// execAuth gets tokens from a kubeconfig's exec plugin.
type execAuth struct {
	cfg        *clientcmdapi.ExecConfig
	context    string
	kubeconfig string
	info       []byte // KUBERNETES_EXEC_INFO
	mu         sync.Mutex
	token      string
	expires    time.Time // zero: until the server refuses it
	failed     error
	failAt     time.Time
}

type execCredential struct {
	Status struct {
		Token               string     `json:"token"`
		ExpirationTimestamp *time.Time `json:"expirationTimestamp"`
		ClientCertData      string     `json:"clientCertificateData"`
		ClientKeyData       string     `json:"clientKeyData"`
	} `json:"status"`
}

// useExecAuth takes over rc's exec plugin when it gives tokens: rc then sends
// the token itself. A plugin giving client certificates stays with client-go
// (after one timed login, so an expired one fails clearly here).
func useExecAuth(rc *rest.Config, context, kubeconfig string) error {
	if rc.ExecProvider == nil {
		return nil
	}
	a := &execAuth{cfg: rc.ExecProvider, context: context, kubeconfig: kubeconfig}
	// a client is made again for every request while the cluster fails:
	// a login that just failed isn't tried again at once
	key := strings.Join(append([]string{context, kubeconfig, rc.ExecProvider.Command}, rc.ExecProvider.Args...), "|")
	if f, ok := recentFails.Load(key); ok && time.Since(f.(failure).at) < loginRetry {
		return f.(failure).err
	}
	spec := map[string]any{"interactive": false}
	if rc.ExecProvider.ProvideClusterInfo {
		cl := map[string]any{"server": rc.Host, "insecure-skip-tls-verify": rc.Insecure}
		if len(rc.CAData) > 0 {
			cl["certificate-authority-data"] = base64.StdEncoding.EncodeToString(rc.CAData)
		}
		if rc.ServerName != "" {
			cl["tls-server-name"] = rc.ServerName
		}
		spec["cluster"] = cl
	}
	a.info, _ = json.Marshal(map[string]any{"apiVersion": rc.ExecProvider.APIVersion, "kind": "ExecCredential", "spec": spec})
	cred, err := a.run()
	if err != nil {
		recentFails.Store(key, failure{err, time.Now()})
		return err
	}
	recentFails.Delete(key)
	if cred.Status.Token == "" {
		return nil // certificates: client-go goes on with the plugin
	}
	a.keep(cred)
	rc.ExecProvider = nil
	rc.Wrap(func(rt http.RoundTripper) http.RoundTripper { return &tokenRT{a: a, rt: rt} })
	return nil
}

func (a *execAuth) keep(c *execCredential) {
	a.token = c.Status.Token
	a.expires = time.Time{}
	if c.Status.ExpirationTimestamp != nil {
		a.expires = *c.Status.ExpirationTimestamp
	}
}

// get returns a valid token, running the plugin when needed.
func (a *execAuth) get() (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.token != "" && (a.expires.IsZero() || time.Until(a.expires) > 30*time.Second) {
		return a.token, nil
	}
	if a.failed != nil && time.Since(a.failAt) < loginRetry {
		return "", a.failed
	}
	c, err := a.run()
	if err != nil {
		a.token, a.failed, a.failAt = "", err, time.Now()
		return "", err
	}
	a.failed = nil
	a.keep(c)
	return a.token, nil
}

// refused: the server rejected tok; the next request gets a new one.
func (a *execAuth) refused(tok string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.token == tok {
		a.token = ""
	}
}

var urlRe = regexp.MustCompile(`https?://(?:localhost|127\.0\.0\.1)(?::\d+)?/[^\s"']*`)

// run starts the plugin once, with the time limit.
func (a *execAuth) run() (*execCredential, error) {
	ctx, cancel := context.WithTimeout(context.Background(), loginTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, a.cfg.Command, a.cfg.Args...)
	cmd.Env = os.Environ()
	for _, e := range a.cfg.Env {
		cmd.Env = append(cmd.Env, e.Name+"="+e.Value)
	}
	cmd.Env = append(cmd.Env, "KUBERNETES_EXEC_INFO="+string(a.info))
	var out bytes.Buffer
	errOut := &tailBuffer{max: 4096}
	cmd.Stdout, cmd.Stderr = &out, errOut
	cmd.WaitDelay = 2 * time.Second // a plugin's children may hold the pipes
	err := cmd.Run()
	le := &LoginError{Context: a.context, Kubeconfig: a.kubeconfig, Plugin: filepath.Base(a.cfg.Command)}
	if ctx.Err() != nil {
		le.TimedOut = true
		le.URL = urlRe.FindString(errOut.String())
		return nil, le
	}
	if err != nil {
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			le.Detail = "not found"
			if a.cfg.InstallHint != "" {
				le.Detail += "; " + strings.TrimSpace(a.cfg.InstallHint)
			}
			return nil, le
		}
		le.Detail = lastLine(errOut.String())
		if le.Detail == "" {
			le.Detail = err.Error()
		}
		return nil, le
	}
	var c execCredential
	if err := json.Unmarshal(out.Bytes(), &c); err != nil || (c.Status.Token == "" && c.Status.ClientCertData == "") {
		le.Detail = "it printed no credential"
		return nil, le
	}
	return &c, nil
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	l := strings.TrimSpace(lines[len(lines)-1])
	if len(l) > 300 {
		l = l[:300] + "…"
	}
	return l
}

// tailBuffer keeps the last max bytes written.
type tailBuffer struct {
	max int
	b   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.b = append(t.b, p...)
	if len(t.b) > t.max {
		t.b = t.b[len(t.b)-t.max:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string { return string(t.b) }

// tokenRT adds the plugin's token to each request.
type tokenRT struct {
	a  *execAuth
	rt http.RoundTripper
}

func (t *tokenRT) RoundTrip(r *http.Request) (*http.Response, error) {
	tok, err := t.a.get()
	if err != nil {
		return nil, err
	}
	r2 := r.Clone(r.Context())
	r2.Header.Set("Authorization", "Bearer "+tok)
	resp, err := t.rt.RoundTrip(r2)
	if err == nil && resp.StatusCode == http.StatusUnauthorized {
		t.a.refused(tok)
	}
	return resp, err
}

func (t *tokenRT) WrappedRoundTripper() http.RoundTripper { return t.rt }
