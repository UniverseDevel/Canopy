package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

const testToken = "0123456789abcdef0123"

func get(h http.Handler, url string, hdr map[string]string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", url, nil)
	r.Host = "127.0.0.1:8765"
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestTokenCookie(t *testing.T) {
	t.Setenv("CANOPY_CONFIG_DIR", t.TempDir())
	s := &Server{token: testToken, audit: newAudit()}
	h := s.routes()

	// without a token or cookie: nothing
	if w := get(h, "/", nil); w.Code != http.StatusForbidden {
		t.Fatalf("plain / = %d", w.Code)
	}
	if w := get(h, "/?token=wrongwrongwrongwrong", nil); w.Code != http.StatusForbidden || len(w.Result().Cookies()) != 0 {
		t.Fatalf("wrong token = %d, cookies %v", w.Code, w.Result().Cookies())
	}

	// the token URL sets the cookie and sends the browser to the plain address
	w := get(h, "/?token="+testToken, nil)
	if w.Code != http.StatusSeeOther || w.Header().Get("Location") != "/" {
		t.Fatalf("token URL = %d to %q", w.Code, w.Header().Get("Location"))
	}
	cs := w.Result().Cookies()
	if len(cs) != 1 || cs[0].Value != testToken || !cs[0].HttpOnly || cs[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("cookie = %+v", cs)
	}
	c := cs[0]

	// with the cookie: the page, and the token for the header
	if w := get(h, "/", nil, c); w.Code != http.StatusOK {
		t.Fatalf("/ with cookie = %d", w.Code)
	}
	w = get(h, "/api/session", nil, c)
	var got struct{ Token string }
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Token != testToken {
		t.Fatalf("/api/session = %d %s", w.Code, w.Body)
	}
	if w := get(h, "/api/session", nil); w.Code != http.StatusForbidden {
		t.Fatalf("/api/session without cookie = %d", w.Code)
	}

	// the API wants the header: the cookie alone isn't enough
	if w := get(h, "/api/info", nil, c); w.Code != http.StatusForbidden {
		t.Fatalf("API with cookie only = %d", w.Code)
	}
	if w := get(h, "/api/audit", map[string]string{"X-Canopy-Token": testToken}); w.Code != http.StatusOK {
		t.Fatalf("API with header = %d %s", w.Code, w.Body)
	}

	// a cookie from an earlier token (a restart without a fixed one) is refused
	old := &http.Cookie{Name: c.Name, Value: "stalestalestalestale"}
	if w := get(h, "/", nil, old); w.Code != http.StatusForbidden {
		t.Fatalf("/ with a stale cookie = %d", w.Code)
	}
}
