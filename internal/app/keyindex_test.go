package app

import (
	"testing"

	"github.com/UniverseDevel/Canopy/internal/fixtures"
)

func TestKeyIndexed(t *testing.T) {
	in := []fixtures.Leaf{
		{Path: "/System/bgp-items/dom-items/Dom-list[name=default]/af-items/DomAf-list[0]/advPip", Value: "enabled"},
		{Path: "/System/bgp-items/dom-items/Dom-list[name=default]/af-items/DomAf-list[0]/type", Value: "l2vpn-evpn"},
		{Path: "/System/bgp-items/dom-items/Dom-list[name=default]/peer-items/Peer-list[name=p1]/af-items/PeerAf-list[0]/type", Value: "l2vpn-evpn"},
		{Path: "/System/bgp-items/dom-items/Dom-list[name=default]/peer-items/Peer-list[name=p1]/af-items/PeerAf-list[0]/sendComExt", Value: "enabled"},
		{Path: "/System/x-items/X-list[0]/value", Value: "1"}, // no key leaf: left alone
		{Path: "/System/x-items/X-list[0]/other", Value: "2"},
	}
	out := keyIndexed(in)
	want := []string{
		"/System/bgp-items/dom-items/Dom-list[name=default]/af-items/DomAf-list[type=l2vpn-evpn]/advPip",
		"/System/bgp-items/dom-items/Dom-list[name=default]/af-items/DomAf-list[type=l2vpn-evpn]/type",
		"/System/bgp-items/dom-items/Dom-list[name=default]/peer-items/Peer-list[name=p1]/af-items/PeerAf-list[type=l2vpn-evpn]/type",
		"/System/bgp-items/dom-items/Dom-list[name=default]/peer-items/Peer-list[name=p1]/af-items/PeerAf-list[type=l2vpn-evpn]/sendComExt",
		"/System/x-items/X-list[0]/value",
	}
	for i, w := range want {
		if out[i].Path != w {
			t.Errorf("%d: %s, want %s", i, out[i].Path, w)
		}
	}
}

func TestKeyIndexedByIdLeaf(t *testing.T) {
	out := keyIndexed([]fixtures.Leaf{
		{Path: "/System/eps-items/epId-items/Ep-list[0]/epId", Value: "1"},
		{Path: "/System/eps-items/epId-items/Ep-list[0]/nws-items/vni-items/Nw-list[0]/vni", Value: "100010"},
		{Path: "/System/eps-items/epId-items/Ep-list[0]/nws-items/vni-items/Nw-list[0]/suppressARP", Value: "off"},
	})
	if out[2].Path != "/System/eps-items/epId-items/Ep-list[epId=1]/nws-items/vni-items/Nw-list[vni=100010]/suppressARP" {
		t.Errorf("got %s", out[2].Path)
	}
}

func TestKeyIndexedSingleLeaf(t *testing.T) {
	out := keyIndexed([]fixtures.Leaf{{Path: "/System/x/RttEntry-list[0]/rtt", Value: "route-target:unknown:0:0"}})
	if out[0].Path != "/System/x/RttEntry-list[rtt=route-target:unknown:0:0]/rtt" {
		t.Errorf("got %s", out[0].Path)
	}
}
