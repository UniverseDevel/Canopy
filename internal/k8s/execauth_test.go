package k8s

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/UniverseDevel/Canopy/internal/apperr"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// The test binary doubles as an exec credential plugin.
func TestMain(m *testing.M) {
	switch os.Getenv("CANOPY_TEST_PLUGIN") {
	case "token":
		if !strings.Contains(os.Getenv("KUBERNETES_EXEC_INFO"), `"interactive":false`) {
			fmt.Fprintln(os.Stderr, "no exec info")
			os.Exit(2)
		}
		fmt.Print(`{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"t-` + os.Getenv("CANOPY_TEST_TOKEN") + `"}}`)
		os.Exit(0)
	case "browser":
		fmt.Fprintln(os.Stderr, "Please visit the following URL in your browser: http://localhost:8000/")
		time.Sleep(time.Hour)
		os.Exit(0)
	case "fail":
		fmt.Fprintln(os.Stderr, "starting\nerror: get-token: refresh token expired")
		os.Exit(1)
	}
	os.Exit(m.Run())
}

func plugin(mode string) *clientcmdapi.ExecConfig {
	return &clientcmdapi.ExecConfig{Command: os.Args[0], APIVersion: "client.authentication.k8s.io/v1",
		Env: []clientcmdapi.ExecEnvVar{{Name: "CANOPY_TEST_PLUGIN", Value: mode}, {Name: "CANOPY_TEST_TOKEN", Value: "1"}}}
}

func TestExecAuthSendsTheToken(t *testing.T) {
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { got = r.Header.Get("Authorization") }))
	defer srv.Close()
	rc := &rest.Config{Host: srv.URL, ExecProvider: plugin("token")}
	if err := useExecAuth(rc, "lab", ""); err != nil {
		t.Fatal(err)
	}
	if rc.ExecProvider != nil {
		t.Fatal("client-go would still run the plugin")
	}
	hc, err := rest.HTTPClientFor(rc)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hc.Get(srv.URL + "/version"); err != nil {
		t.Fatal(err)
	}
	if got != "Bearer t-1" {
		t.Fatalf("Authorization = %q", got)
	}
}

func TestExecAuthWaitingForABrowserTimesOut(t *testing.T) {
	old := loginTimeout
	loginTimeout = time.Second
	defer func() { loginTimeout = old }()
	rc := &rest.Config{Host: "https://127.0.0.1:1", ExecProvider: plugin("browser")}
	start := time.Now()
	err := useExecAuth(rc, "qa-1", "/home/me/.kube/cc")
	var le *LoginError
	if !errors.As(err, &le) || !le.TimedOut || le.URL != "http://localhost:8000/" {
		t.Fatalf("err = %v", err)
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("took %s", d)
	}
	// the error says how to sign in again
	ae := apperr.As(k8sErr(err))
	if ae.Code != apperr.CodeAuth || !strings.Contains(ae.Hint, "kubectl --kubeconfig /home/me/.kube/cc --context qa-1 get ns") {
		t.Fatalf("apperr = %+v", ae)
	}
	// tried again at once: the same error without waiting again
	start = time.Now()
	if err := useExecAuth(&rest.Config{ExecProvider: plugin("browser")}, "qa-1", "/home/me/.kube/cc"); !errors.As(err, &le) {
		t.Fatalf("again: %v", err)
	}
	if time.Since(start) > 500*time.Millisecond {
		t.Fatal("a login that just failed was run again")
	}
}

func TestExecAuthLoginIsSharedAndForgotten(t *testing.T) {
	ForgetLoginFailures()
	old := loginTimeout
	loginTimeout = time.Second
	defer func() { loginTimeout = old }()
	// many contexts of one kubeconfig at once: one plugin run, one wait
	start := time.Now()
	errs := make(chan error, 6)
	for i := 0; i < 6; i++ {
		go func() {
			errs <- useExecAuth(&rest.Config{ExecProvider: plugin("browser")}, fmt.Sprintf("c%d", i), "/k")
		}()
	}
	names := map[string]bool{}
	for i := 0; i < 6; i++ {
		var le *LoginError
		if err := <-errs; !errors.As(err, &le) || !le.TimedOut {
			t.Fatalf("err = %v", err)
		} else {
			names[le.Context] = true
		}
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("took %s", d)
	}
	if len(names) != 6 {
		t.Fatalf("each error names its own context: %v", names)
	}
	// after a reload the login is tried again (and waits again)
	ForgetLoginFailures()
	start = time.Now()
	useExecAuth(&rest.Config{ExecProvider: plugin("browser")}, "c0", "/k")
	if time.Since(start) < 900*time.Millisecond {
		t.Fatal("a forgotten failure was still used")
	}
}

func TestTryLoginsRunsEachLoginOnce(t *testing.T) {
	ForgetLoginFailures()
	old := loginTimeout
	loginTimeout = time.Second
	defer func() { loginTimeout = old }()
	dir := t.TempDir()
	// two logins (a working one, one waiting for a browser) shared by four contexts
	kc := dir + "/config"
	cfg := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: c
  cluster: {server: "https://127.0.0.1:1"}
users:
- name: ok
  user:
    exec: {apiVersion: client.authentication.k8s.io/v1, command: %[1]q, env: [{name: CANOPY_TEST_PLUGIN, value: token}], interactiveMode: Never}
- name: wait
  user:
    exec: {apiVersion: client.authentication.k8s.io/v1, command: %[1]q, env: [{name: CANOPY_TEST_PLUGIN, value: browser}], interactiveMode: Never}
contexts:
- {name: a1, context: {cluster: c, user: ok}}
- {name: a2, context: {cluster: c, user: ok}}
- {name: b1, context: {cluster: c, user: wait}}
- {name: b2, context: {cluster: c, user: wait}}
`, os.Args[0])
	if err := os.WriteFile(kc, []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	n, failed := TryLogins(kc, []string{"a1", "a2", "b1", "b2"})
	if n != 2 || failed != 1 {
		t.Fatalf("logins %d, failed %d", n, failed)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("took %s", d)
	}
	// the failed one is remembered: a context using it fails at once
	start = time.Now()
	if _, err := HasDevices(Options{Kubeconfig: kc, Context: "b2"}); err == nil || time.Since(start) > 500*time.Millisecond {
		t.Fatalf("b2: %v after %s", err, time.Since(start))
	}
}

func TestExecAuthFailureSaysWhy(t *testing.T) {
	err := useExecAuth(&rest.Config{ExecProvider: plugin("fail")}, "qa-2", "")
	var le *LoginError
	if !errors.As(err, &le) || le.TimedOut || !strings.Contains(le.Detail, "refresh token expired") {
		t.Fatalf("err = %v", err)
	}
	missing := &clientcmdapi.ExecConfig{Command: "/no/such/kubelogin", InstallHint: "install kubelogin"}
	if err := useExecAuth(&rest.Config{ExecProvider: missing}, "qa-3", ""); !errors.As(err, &le) || !strings.Contains(le.Detail, "install kubelogin") {
		t.Fatalf("missing plugin: %v", err)
	}
}

func TestNoDevicesSaysWhichCluster(t *testing.T) {
	ae := apperr.As(noDevicesErr("seed-1", errors.New("the server could not find the requested resource")))
	if ae.Code != apperr.CodeNotFound || !strings.Contains(ae.Message, "context seed-1 has no network-operator Devices") || !strings.Contains(ae.Hint, "shoot") {
		t.Fatalf("%+v", ae)
	}
}

func TestKubeconfigIsParsedOnceUntilItChanges(t *testing.T) {
	kc := t.TempDir() + "/config"
	write := func(server string) {
		cfg := fmt.Sprintf("apiVersion: v1\nkind: Config\nclusters:\n- {name: c, cluster: {server: %q}}\nusers:\n- {name: u, user: {token: x}}\ncontexts:\n- {name: a, context: {cluster: c, user: u}}\n- {name: b, context: {cluster: c, user: u}}\n", server)
		if err := os.WriteFile(kc, []byte(cfg), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("https://one.example:6443")
	rc, err := loader(Options{Kubeconfig: kc, Context: "b"}).ClientConfig()
	if err != nil || rc.Host != "https://one.example:6443" {
		t.Fatalf("%v %v", rc, err)
	}
	// a change to the file is seen (another size, so even a coarse mtime tells)
	write("https://another-one.example:6443")
	if rc, err = loader(Options{Kubeconfig: kc, Context: "a"}).ClientConfig(); err != nil || rc.Host != "https://another-one.example:6443" {
		t.Fatalf("after a rewrite: %v %v", rc, err)
	}
	// a copy each time: changing one doesn't change the next
	c1, _ := parsedKubeconfig(kc)
	c1.Clusters["c"].Server = "changed"
	if c2, _ := parsedKubeconfig(kc); c2.Clusters["c"].Server == "changed" {
		t.Fatal("the kept config was changed through a copy")
	}
	ctxs, cur, err := Contexts(Options{Kubeconfig: kc})
	if err != nil || len(ctxs) != 2 || cur != "" {
		t.Fatalf("contexts %v %q %v", ctxs, cur, err)
	}
}
