package web

import (
	"net"
	"net/http"

	"github.com/UniverseDevel/Canopy/internal/apperr"
)

// The token lives in a cookie after the first visit, so the address bar shows
// a plain http://127.0.0.1:<port>/ that can be bookmarked:
//
//   - opening /?token=… with the right token sets the cookie and redirects
//     to /;
//   - / with that cookie serves the page;
//   - the page reads the token from /api/session (cookie only) and sends it in
//     the X-Canopy-Token header, as before.
//
// The API itself still wants the header, not the cookie: cookies for
// 127.0.0.1 reach every port on it, so a page served from another local port
// could otherwise make the browser send them along. Such a page can neither set
// the header nor read /api/session's answer, because Canopy allows no
// cross-origin requests (CORS).

// cookieMaxAge keeps the cookie for a year; it only works while the token is
// the same, which a fixed CANOPY_UI_TOKEN makes it.
const cookieMaxAge = 365 * 24 * 3600

// cookieName includes the port: cookies don't tell ports apart, and two UIs
// (say one on Windows, one in WSL) have different tokens.
func (s *Server) cookieName() string {
	if s.ln != nil {
		if _, port, err := net.SplitHostPort(s.ln.Addr().String()); err == nil {
			return "canopy_token_" + port
		}
	}
	return "canopy_token"
}

func (s *Server) cookieToken(r *http.Request) bool {
	c, err := r.Cookie(s.cookieName())
	return err == nil && s.validToken(c.Value)
}

// index serves the page to a browser holding the token, in the URL (once) or
// in the cookie.
func (s *Server) index(files http.Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if t := r.URL.Query().Get("token"); t != "" {
			if !s.validToken(t) {
				http.Error(w, "Forbidden: wrong token. Open the URL printed by 'canopy ui'.", http.StatusForbidden)
				return
			}
			http.SetCookie(w, &http.Cookie{
				Name: s.cookieName(), Value: t, Path: "/", MaxAge: cookieMaxAge,
				HttpOnly: true, SameSite: http.SameSiteStrictMode,
			})
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		if !s.cookieToken(r) {
			http.Error(w, "Forbidden: open the URL printed by 'canopy ui' (with ?token=…) once in this browser; after that the plain address works.", http.StatusForbidden)
			return
		}
		files.ServeHTTP(w, r)
	}
}

// session gives the page its token, for the X-Canopy-Token header.
func (s *Server) session(w http.ResponseWriter, r *http.Request) {
	if !s.cookieToken(r) {
		writeErr(w, apperr.New(apperr.ClassUsage, "forbidden", "missing or wrong token cookie"), http.StatusForbidden)
		return
	}
	writeJSON(w, map[string]string{"token": s.token})
}
