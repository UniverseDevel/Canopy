package app

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/UniverseDevel/Canopy/internal/fixtures"
)

// Fixtures hold some device lists as JSON arrays without their keys, so their
// leaves come out with an index (".../DomAf-list[0]/advPip"), which no device
// can read. The element's own leaves usually include its key: keyIndexed
// rewrites "[0]" to "[type=l2vpn-evpn]" from the first key-like leaf the
// element has.

var indexSeg = regexp.MustCompile(`^(.*?/[^/\[]+)\[(\d+)\]`)

// keyNames are the leaf names that key lists on the devices, most likely first.
var keyNames = []string{"name", "id", "type", "addr", "address", "prefix", "ifName", "index", "vni", "encap"}

func keyIndexed(leaves []fixtures.Leaf) []fixtures.Leaf {
	for round := 0; round < 4; round++ {
		changed := false
		for i := range leaves {
			m := indexSeg.FindStringSubmatch(leaves[i].Path)
			if m == nil {
				continue
			}
			elem := m[0] // ".../DomAf-list[0]"
			key := ""
			for _, k := range keyNames {
				for _, l := range leaves {
					if l.Path == elem+"/"+k && l.Value != nil {
						key = k + "=" + fmt.Sprint(l.Value)
						break
					}
				}
				if key != "" {
					break
				}
			}
			if key == "" {
				// else a leaf that names or numbers the element: epId, grpListName
				for _, l := range leaves {
					rest := strings.TrimPrefix(l.Path, elem+"/")
					if rest != l.Path && !strings.Contains(rest, "/") && l.Value != nil &&
						(strings.HasSuffix(rest, "Id") || strings.HasSuffix(rest, "Name")) {
						key = rest + "=" + fmt.Sprint(l.Value)
						break
					}
				}
			}
			if key == "" {
				// an element with a single leaf: that leaf is its key
				var only *fixtures.Leaf
				n := 0
				for j := range leaves {
					if strings.HasPrefix(leaves[j].Path, elem+"/") {
						n++
						only = &leaves[j]
					}
				}
				if n == 1 && only.Value != nil {
					if rest := strings.TrimPrefix(only.Path, elem+"/"); !strings.Contains(rest, "/") {
						key = rest + "=" + fmt.Sprint(only.Value)
					}
				}
			}
			if key == "" {
				continue
			}
			keyed := m[1] + "[" + key + "]"
			for j := range leaves {
				if leaves[j].Path == elem || strings.HasPrefix(leaves[j].Path, elem+"/") {
					leaves[j].Path = keyed + strings.TrimPrefix(leaves[j].Path, elem)
					changed = true
				}
			}
		}
		if !changed {
			break
		}
	}
	return leaves
}
