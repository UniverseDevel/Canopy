package web

import "testing"

func TestSetToken(t *testing.T) {
	s := &Server{token: "random"}
	for _, bad := range []string{"", "short", "0123456789abcdef&x=1", "0123456789 abcdef", "0123456789abcdef\n"} {
		if err := s.SetToken(bad); err == nil {
			t.Errorf("SetToken(%q) accepted", bad)
		}
	}
	if s.token != "random" {
		t.Fatalf("a rejected token replaced the old one: %q", s.token)
	}
	if err := s.SetToken("0123456789abcdef"); err != nil {
		t.Fatal(err)
	}
	if !s.validToken("0123456789abcdef") || s.validToken("random") {
		t.Error("the fixed token isn't the one checked")
	}
}
