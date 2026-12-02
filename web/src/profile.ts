// The cluster profile the network-operator workspace shows. What the browser
// remembers about a cluster's view (the selected Device, the Topology's
// namespace, labels, layer, collapsed groups) is kept per profile: the keys
// get the profile's name in front ("" while there are no profiles).

let current = "";

export const currentProfile = () => current;
export function setCurrentProfile(p: string) { current = p; }

// scoped is a storage key for the current profile.
export const scoped = (k: string) => (current ? `${current}/${k}` : k);

// The keys kept per profile, without their "canopy." prefix.
export const SCOPED_TOPO = ["ns", "groupKey", "roleKey", "bgwKey", "layer", "vni", "collapsed", "dir"];
export const SCOPED_MAIN = ["cluster.selected", "cluster.collapsed"];

function ls(): Storage | null { try { return localStorage; } catch { return null; } }

// fullKeys lists a profile's storage keys (with "canopy." in front).
function fullKeys(p: string): string[] {
  const at = (k: string) => (p ? `${p}/${k}` : k);
  return [...SCOPED_TOPO.map((k) => "canopy.topo." + at(k)), ...SCOPED_MAIN.map((k) => "canopy." + at(k))];
}

// adoptUnscoped moves what an older version kept for the one cluster to the
// given profile, once (the first time there is a profile).
export function adoptUnscoped(p: string) {
  const s = ls();
  if (!s || !p || s.getItem("canopy.profiles.adopted")) return;
  moveKeys("", p);
  s.setItem("canopy.profiles.adopted", "1");
}

// moveKeys moves a profile's view state to another name (a rename), or drops
// it when to is null (a delete).
export function moveKeys(from: string, to: string | null) {
  const s = ls();
  if (!s) return;
  const src = fullKeys(from), dst = to === null ? [] : fullKeys(to);
  src.forEach((k, i) => {
    let v = s.getItem(k);
    if (v === null) return;
    s.removeItem(k);
    if (to === null) return;
    // the selected Device's key names its profile
    if (k.endsWith("cluster.selected")) v = deviceKeyFor(to, v);
    s.setItem(dst[i], v);
  });
}

// deviceKey is a cluster Device's key in the device list: Devices of two
// clusters may share a namespace and name.
export const deviceKey = (profile: string, namespace: string, name: string) => `k:${profile}:${namespace}/${name}`;

// deviceKeyFor rewrites a stored Device key (old "k:ns/name" or
// "k:profile:ns/name") for a profile.
function deviceKeyFor(profile: string, key: string): string {
  const m = /^k:(?:[^:/]*:)?([^/]+)\/(.+)$/.exec(key);
  return m ? deviceKey(profile, m[1], m[2]) : key;
}
