// Topology tab (network-operator workspace): the cluster's Devices drawn with
// their ports and the links between them, plus every other operator object
// placed on the device, port or link it configures. Click anything to see the
// resources responsible for it. Read-only: the data is the cluster's (Device
// status, Interface status and labels); no device is contacted.

import { SCOPED_TOPO, scoped } from "./profile";
import { fileName, picture, png, save } from "./svgexport";
import { api, ApiError, EditResult, ObjRef, opApi, TraceEnd, TraceResult, OpOptions, TopoDevice, TopoExternal, TopoGraph, TopoIface, TopoLink, TopoPort, TopoResource, TopoSegment, TopoSession } from "./api";
import { append, clear, h, isoTime, modal, toast, type Child } from "./dom";
import { errText } from "./config";
import { help } from "./help";
import { stringify } from "./json";
import { platformOf, shortProvider, VENDOR_LABEL, type Platform } from "./operator";

export interface TopoContext {
  options(): OpOptions;
  openDevice(namespace: string, name: string): void; // select it in the cluster list, show Resources
  session(namespace: string, name: string): Promise<string>; // a gNMI session to the Device (connects read-only when needed)
  groupingChanged?(): void; // the group label changed: the cluster list regroups
  deviceSelected?(namespace: string, name: string): void; // a Device (or one of its ports) picked here: the cluster list follows
}

// The comparison with the devices (phase 5): every object on a Device run
// through Verify, which reads over gNMI the leaves the object's provider
// writes and compares them with the spec.
interface Compared {
  verdict: string; // pass, fail, unknown; na: the provider has no fixture for the kind; error: couldn't check
  detail: string;
  ok: number; total: number;
  leaves: { path: string; expected?: unknown; actual?: unknown; status: string }[];
  spec: string; // the spec compared, to tell when it changed since
  at: Date;
}

// what describes one cluster's view is kept per cluster profile
const topoKey = (k: string) => "canopy.topo." + (SCOPED_TOPO.includes(k) ? scoped(k) : k);
const store = {
  get(k: string, d = ""): string { try { return localStorage.getItem(topoKey(k)) ?? d; } catch { return d; } },
  set(k: string, v: string) { try { localStorage.setItem(topoKey(k), v); } catch { /* unavailable */ } },
};

const SVGNS = "http://www.w3.org/2000/svg";
function s<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number | undefined> = {}, ...kids: (SVGElement | string | null)[]): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(k, String(v));
  for (const c of kids) if (c !== null) el.append(c);
  return el;
}

// Roles in drawing order, top to bottom; unknown roles go below them.
// More than CROWD neighbors on the same switches are one box until opened;
// opened, they wrap in rows of COLS.
const CROWD = 8, COLS = 8, WRAP_GAP = 40, HGAP = 26;
// left to right: card width, port pitch along a side, gap between groups;
// a card's text: line height and character width
const CARD_W = 240, PSTEP = 24, GROUP_GAP = 60, LINE_H = 14, CH = 6.3;
// where a link leaves a node, and the direction it leaves in
interface PortAt { x: number; y: number; dx: number; dy: number }
interface Crowd { id: string; key: string; mac: boolean; members: TopoExternal[] }

const ROLE_ORDER = ["superspine", "spine", "border", "border-leaf", "borderleaf", "aggregation", "leaf", "tor", "access", "server", "host"];
// Other ways inventories write the roles: abbreviations, and a prefix naming
// the fabric (evpn-spine, evpn-leaf).
const ROLE_ALIAS: Record<string, string> = { "super-spine": "superspine", ss: "superspine", brd: "border", bl: "border", agg: "aggregation", "top-of-rack": "tor" };
function normRole(v: string): string {
  const r = v.trim().toLowerCase();
  if (ROLE_ORDER.includes(r)) return r;
  if (ROLE_ALIAS[r]) return ROLE_ALIAS[r];
  // the last part of evpn-spine, fabric_leaf
  const last = r.split(/[-_ ]/).pop() ?? "";
  if (ROLE_ORDER.includes(last)) return last;
  return ROLE_ALIAS[last] ?? r;
}
const LINK_TEXT: Record<string, string> = {
  verified: "Verified: intended, and LLDP sees exactly this neighbor.",
  mismatch: "Mismatch: intended, but LLDP sees a different neighbor or port.",
  naming: "Naming: intended and seen on the same port, but the operator reports PortMismatch because the two ends write the port differently (eth1/53 and Ethernet1/53). The cabling is right.",
  missing: "Missing: intended, LLDP runs, but sees no neighbor on these ports.",
  unexpected: "Unexpected: LLDP sees this neighbor, but no label or annotation intends it.",
  unknown: "Unknown: intended, but there is no LLDP data for these ports (the provider doesn't report neighbors, or the Interface isn't configured).",
};
const CAT_LABEL: Record<string, string> = {
  interfaces: "Interfaces", link: "Link protocols", routing: "Routing", overlay: "Overlay and L2", policy: "Policy",
  system: "System", provider: "Provider settings", ipam: "Address pools", fabric: "Fabric intent", other: "Other",
};
const CAT_ORDER = Object.keys(CAT_LABEL);
const SESS_TEXT: Record<string, string> = {
  up: "Up: every end that reports the session reports it established (BGP) or full (OSPF).",
  inferred: "Inferred (IS-IS): the operator reports no IS-IS adjacencies, so this is inferred: the link is up and IS-IS is ready on both ends, or BGP between the two devices' IS-IS loopbacks is established (it needs a working underlay).",
  down: "Down: an end reports the session, but not established or full.",
  missing: "Missing: both ends' config intends it (OSPF or IS-IS on both ends of a link), but neither reports it, or the IS-IS levels or areas don't match.",
  partial: "Partial: only one Device configures the session; the other end is a Device without the matching peer.",
  unknown: "Unknown: configured, but no state is reported (for example, the peer isn't managed).",
};
const TUN_TEXT: Record<string, string> = {
  up: "Both VTEPs and their VNI config are ready.",
  down: "A VTEP or the VNI config on one end isn't ready.",
};

type Layer = "physical" | "underlay" | "overlay";
// a BGP session carrying EVPN is the overlay's control plane (it tells VTEPs
// which hosts sit behind which VTEP); OSPF, IS-IS, PIM and BGP carrying only
// IP unicast make the underlay, the routed fabric the VXLAN packets cross
const protoLabel = (p: string) => (p === "isis" ? "IS-IS" : p.toUpperCase());
const overlaySess = (x: { proto: string; info?: string[] }) => x.proto === "bgp" && !!x.info?.includes("L2VPN EVPN");
type Sel = { t: "cluster" } | { t: "device"; id: string } | { t: "port"; dev: string; port: string } | { t: "link"; id: string }
  | { t: "ext"; id: string } | { t: "res"; id: string } | { t: "kind"; kind: string }
  | { t: "sess"; id: string } | { t: "seg"; id: string } | { t: "tun"; id: string } | { t: "trace" };

// a VXLAN tunnel between two VTEPs, for every segment both take part in
interface Tunnel { id: string; a: string; b: string; vnis: number[]; state: string; kind: string }

// geometry
// group name tabs: height and font size at zoom 1, smallest text height on screen
const TAB_H = 28, TAB_FONT = 17, TAB_MIN_PX = 14;
const PW = 38, PH = 16, PORT_W = 32, BOX_MIN = 170, BOX_H = 62, GBOX_H = 76, ROW_GAP = 120, COL_GAP = 90, GROUP_PAD = 24, HOST_GAP = 70;
// the strip of devices with an unknown role under their group: the gap
// between its cards top down (STRIP_H), and above it and between its rows
// left to right (STRIP_GAP)
const STRIP_H = 60, STRIP_GAP = 100;

interface Placed { x: number; y: number; w: number; h: number }

export function topologyTab(ctx: TopoContext) {
  let graph: TopoGraph | null = null;
  // devices of groups without links: laid out by kind, not by role (draw sets it)
  let flatDev = new Set<string>();
  let context = "";
  let sel: Sel = { t: "cluster" };
  let fingerprints: Map<string, string> | null = null;
  let revision = "", revNs = ""; // the server's watch revision of the graph shown
  let changed = new Map<string, number>(); // element key -> time it changed
  const recent: { time: Date; text: string; full: string; key: string }[] = [];
  // the load under way, and which cluster it is for (profileChanged moves on)
  let inflight: Promise<void> | null = null, inflightGen = -1, gen = 0;
  let timer = 0;
  let view = { x: 0, y: 0, k: 1 };
  let fitted = false;

  // ----- toolbar -----
  const groupKey = h("input", { class: "topo-key", placeholder: "label key", list: "topo-label-keys", value: store.get("groupKey", "") });
  const ROLE_KEY = "networking.metal.ironcore.dev/role";
  const roleKey = h("input", { class: "topo-key", placeholder: "label key", list: "topo-label-keys", value: store.get("roleKey", ROLE_KEY) });
  const bgwKey = h("input", { class: "topo-key", placeholder: "label key", list: "topo-label-keys", value: store.get("bgwKey", "") });
  const keyList = h("datalist", { id: "topo-label-keys" });
  const unusedChk = h("input", { type: "checkbox", checked: store.get("unused") === "1" });
  const ipChk = h("input", { type: "checkbox", checked: store.get("ips", "1") === "1" });
  const liveChk = h("input", { type: "checkbox", checked: store.get("live", "1") === "1" });
  // left to right (tiers as columns, tall cards with ports on their sides) or
  // top down; kept per cluster
  const dirSel = h("select", { title: "Direction: left to right (tiers as columns, ports on the cards' sides) or top down (tiers as rows)" },
    h("option", { value: "lr" }, "→ Left to right"), h("option", { value: "td" }, "↓ Top down")) as HTMLSelectElement;
  dirSel.value = store.get("dir", "lr");
  dirSel.addEventListener("change", () => { store.set("dir", dirSel.value); fitted = false; draw(); });
  // many neighbors on the same switches in one box with a count (off: all shown)
  const crowdChk = h("input", { type: "checkbox", checked: store.get("crowds") === "1" }) as HTMLInputElement;
  crowdChk.addEventListener("change", () => { store.set("crowds", crowdChk.checked ? "1" : "0"); fitted = false; draw(); });
  const layerSel = h("select", { title: "What to draw over the devices" },
    h("option", { value: "physical" }, "Physical"), h("option", { value: "underlay" }, "Underlay"), h("option", { value: "overlay" }, "Overlay"));
  const storedLayer = () => ({ routing: "underlay" } as Record<string, string>)[store.get("layer", "physical")] ?? store.get("layer", "physical");
  layerSel.value = storedLayer();
  const vniSel = h("select", { title: "Which overlay segment (VNI) to draw" }, h("option", { value: "" }, "all VNIs"));
  const vniLabel = h("label", { class: "small" }, "VNI ", vniSel);
  const layer_ = () => layerSel.value as Layer;
  layerSel.addEventListener("change", () => { store.set("layer", layerSel.value); draw(); renderSide(); });
  vniSel.addEventListener("change", () => { store.set("vni", vniSel.value); draw(); });
  const status = h("span", { class: "muted small" });
  // the namespace drawn: one, or all (a big cluster can be read one namespace at a time)
  const nsSel = h("select", { title: "Namespace to read; all namespaces when empty" }, h("option", { value: "" }, "all namespaces")) as HTMLSelectElement;
  const namespaces = new Set<string>();
  const wantNs = store.get("ns", "");
  if (wantNs) { namespaces.add(wantNs); nsSel.append(h("option", { value: wantNs }, wantNs)); nsSel.value = wantNs; }
  nsSel.addEventListener("change", () => { store.set("ns", nsSel.value); fingerprints = null; trace = null; pick = null; showPick(); fitted = false; load(); });
  function fillNamespaces() {
    const cur = nsSel.value;
    clear(nsSel);
    nsSel.append(h("option", { value: "" }, "all namespaces"), ...[...namespaces].sort().map((n) => h("option", { value: n }, n)));
    nsSel.value = cur;
  }
  // the trace bar: pick where a frame starts and ends, by host or by port
  const traceFrom = h("select", { title: "Where the frame starts: a host, or a port carrying a VNI" }) as HTMLSelectElement;
  const traceTo = h("select", { title: "Where it goes: a host or port on the same VNI" }) as HTMLSelectElement;
  // picking the ends on the drawing instead: the button and what to click next
  const pickBtn = h("button", { class: "small toggle", title: "Pick where the frame starts and where it goes by clicking them on the drawing", onclick: () => { if (pick) stopPicking(); else startPicking(); } }, "⌖ Pick on the drawing");
  const pickHintEl = h("span", { class: "small topo-pickhint" });
  const traceBar = h("div", { class: "row topo-tracebar", hidden: true },
    h("b", { class: "small" }, "Trace a frame"),
    h("label", { class: "small" }, "from ", traceFrom), h("label", { class: "small" }, "to ", traceTo),
    h("button", { class: "small primary", onclick: () => { const f = endOf(traceFrom.value), to = endOf(traceTo.value); if (f && to) { pick = null; showPick(); runTrace(f.vni, f.end, to.end); } } }, "Trace"),
    pickBtn, pickHintEl,
    h("button", { class: "small", title: "Close the trace bar and remove the trace", onclick: () => { traceBar.hidden = true; trace = null; capture = null; pick = null; showPick(); select({ t: "cluster" }); } }, "✕"));
  traceFrom.addEventListener("change", () => {
    fillTraceTo();
    // picking: the list chose where it starts
    if (pick) { const f = endOf(traceFrom.value); pick.from = f ? [f] : undefined; showPick(); draw(); }
  });
  for (const [el, k] of [[groupKey, "groupKey"], [roleKey, "roleKey"], [bgwKey, "bgwKey"]] as const) {
    el.addEventListener("change", () => { store.set(k, el.value.trim()); fitted = false; draw(); if (k === "groupKey") ctx.groupingChanged?.(); });
  }
  unusedChk.addEventListener("change", () => { store.set("unused", unusedChk.checked ? "1" : "0"); draw(); });
  ipChk.addEventListener("change", () => { store.set("ips", ipChk.checked ? "1" : "0"); draw(); });
  liveChk.addEventListener("change", () => { store.set("live", liveChk.checked ? "1" : "0"); schedule(); });

  // the side panel can be hidden to give the drawing the whole width
  const sideBtn = h("button", { class: "small", onclick: () => setSide(store.get("side", "1") !== "1") });
  const toolbar = h("div", { class: "row topo-toolbar" },
    h("button", { class: "small", title: "Trace a frame between two hosts or ports: every hop, where it is wrapped in VXLAN and unwrapped, every equal-cost path", onclick: () => openTraceBar() }, "Trace…"),
    h("label", { class: "small", title: "Physical: ports and cabling. Underlay: the routed fabric the VXLAN packets cross (OSPF, IS-IS, PIM, BGP for IP unicast). Overlay: what rides on it (EVPN sessions, VTEPs, VXLAN tunnels, the ports carrying each VNI)." }, "Layer ", layerSel),
    vniLabel,
    h("label", { class: "small" }, "Namespace ", nsSel),
    h("label", { class: "small", title: "Device label that groups Devices into boxes (an AZ, site or pod). Empty: no groups." }, "Group by ", groupKey),
    h("label", { class: "small", title: "Device label with the role (spine, leaf, …): sets the rows, spines on top" }, "Role ", roleKey),
    h("label", { class: "small", title: "Device label marking border gateways (any value but \"false\")" }, "BGW ", bgwKey),
    keyList,
    h("label", { class: "check small", title: "Draw every port the device reports, not only the configured or linked ones" }, unusedChk, "All ports"),
    h("label", { class: "check small", title: "Show interface addresses next to the ports" }, ipChk, "IPs"),
    dirSel,
    h("label", { class: "check small", title: `Sum up more than ${CROWD} neighbors on the same switches (servers, NICs LLDP knows only by MAC address) in one box with a count, and their ports in one bundle` }, crowdChk, "Sum up crowds"),
    h("label", { class: "check small", title: "Reload every 10 seconds while this tab is open; changes are highlighted" }, liveChk, "Live"),
    h("button", { class: "small icon", title: "Reload now", onclick: () => load() }, "↻"),
    h("button", { class: "small", title: "Fit the drawing into the view", onclick: () => { fitted = false; fit(); } }, "Fit"),
    h("button", { class: "small", title: "Collapse every group into one box (click a group's name to expand it)", onclick: () => { store.set("collapsed", JSON.stringify(graph ? [...new Set(graph.devices.map((d) => label(d, groupKey.value.trim())).filter(Boolean))] : [])); openCrowds = new Set(); fitted = false; draw(); } }, "Collapse all"),
    h("button", { class: "small", title: "Expand every group, and every box that sums up many neighbors", onclick: () => { store.set("collapsed", "[]"); openCrowds = new Set(crowdIds); fitted = false; draw(); } }, "Expand all"),
    h("span", { class: "grow" }),
    h("button", { class: "small", title: "Save the whole drawing as it is shown (layer, groups, selection) as an SVG file", onclick: () => exportAs("svg") }, "SVG"),
    h("button", { class: "small", title: "Save the whole drawing as it is shown as a PNG image (twice the screen size)", onclick: () => exportAs("png") }, "PNG"),
    sideBtn, help("topology"));

  // exportAs saves the whole drawing, not just the part in view
  async function exportAs(kind: "svg" | "png") {
    if (!graph || canvas.hidden || !layer.childNodes.length) { toast("Nothing drawn yet", "err"); return; }
    try {
      const bg = getComputedStyle(canvas.parentElement ?? canvas).backgroundColor || "#ffffff"; // the drawing area's, in the current theme
      // the file is drawn at zoom 1: group name tabs at their normal size
      const tabs = [...layer.querySelectorAll<SVGGElement>(".topo-group-tab")];
      const kept = tabs.map((t) => t.getAttribute("transform"));
      tabs.forEach((t) => t.removeAttribute("transform"));
      const p = picture(svg, layer, bg);
      tabs.forEach((t, i) => { if (kept[i]) t.setAttribute("transform", kept[i]!); });
      const name = fileName("topology", context, nsSel.value, layer_(), layer_() === "overlay" && vniSel.value ? "vni" + vniSel.value : "",
        new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")) + "." + kind;
      save(kind === "svg" ? new Blob([p.svg], { type: "image/svg+xml" }) : await png(p), name);
      toast(`Saved ${name}`);
    } catch (e) { toast("Export: " + errText(e), "err"); }
  }
  // the status sits over the drawing, so its text changing never moves the
  // layout (a wrapping toolbar would otherwise push the drawing up and down)
  status.classList.add("topo-status");

  // ----- canvas -----
  const svg = s("svg", { class: "topo-svg" });
  const layer = s("g");
  svg.append(layer);
  const canvas = h("div", { class: "topo-canvas" });
  canvas.append(svg);
  const legend = h("div", { class: "topo-legend small" });
  function renderLegend() {
    clear(legend);
    // the platforms in view, each with its colour and how many devices run it
    const plats = new Map<string, { pl: Platform; n: number }>();
    for (const d of graph?.devices ?? []) { const pl = platformOf(d); const e = plats.get(pl.label) ?? plats.set(pl.label, { pl, n: 0 }).get(pl.label)!; e.n++; }
    if (plats.size) append(legend, ...[...plats.values()].sort((a, b) => b.n - a.n || a.pl.label.localeCompare(b.pl.label))
      .map(({ pl, n }) => h("span", { class: "plat-key", title: `${n} device${n === 1 ? "" : "s"}: ${platTitle(pl)}` }, h("i", { class: `plat plat-${pl.key}` + (pl.guessed ? " guessed" : "") }), `${pl.label} (${n})`)),
      h("span", { class: "legend-sep" }));
    const ports = [
      h("span", { title: "Interface operationally up" }, h("i", { class: "pt pt-up" }), "up"),
      h("span", { title: "Interface operationally down" }, h("i", { class: "pt pt-down" }), "down"),
      h("span", { title: "Admin state Down" }, h("i", { class: "pt pt-admin" }), "admin down"),
      h("span", { title: "Configured by an Interface the operator couldn't apply or judge" }, h("i", { class: "pt pt-warn" }), "not ready"),
      h("span", { title: "Reported by the device, no Interface configures it" }, h("i", { class: "pt pt-free" }), "unconfigured")];
    switch (layer_()) {
      case "physical":
        append(legend, ...["verified", "naming", "mismatch", "missing", "unexpected", "unknown"].map((st) => h("span", { title: LINK_TEXT[st] }, h("i", { class: "lk lk-" + st }), st)), ...ports);
        break;
      case "underlay":
        append(legend, h("span", { title: "OSPF or IS-IS adjacency, over the physical link" }, h("i", { class: "ss ospf" }), "OSPF / IS-IS"),
          h("span", { title: "BGP session carrying IP unicast (not EVPN)" }, h("i", { class: "ss bgp" }), "BGP (IP)"),
          ...["up", "inferred", "down", "missing", "partial", "unknown"].map((st) => h("span", { title: SESS_TEXT[st] }, h("i", { class: "ss st-" + st }), st)),
          h("span", { class: "muted", title: "RP: holds a PIM rendezvous point address (multicast for broadcasts in the overlay)." }, "RP · PIM on the device"));
        break;
      case "overlay":
        append(legend, h("span", { title: "BGP session carrying L2VPN EVPN: the overlay's control plane" }, h("i", { class: "ss bgp" }), "EVPN session"),
          h("span", { title: "VXLAN tunnel between two VTEPs that share a VNI" }, h("i", { class: "ss tun" }), "VXLAN tunnel"),
          ...["up", "down"].map((st) => h("span", { title: TUN_TEXT[st] }, h("i", { class: "ss st-" + st }), st)),
          h("span", { title: "A port carrying a VLAN mapped to the VNI (access or trunk)" }, h("i", { class: "pt pt-carry" }), "carries the VNI"),
          h("span", { title: "Border gateway: a BorderGateway object or the BGW label" }, h("i", { class: "pt pt-bgw" }), "border gateway"));
        break;
    }
  }
  const empty = h("p", { class: "muted topo-empty" }, "Loading…");

  // ----- side panel -----
  const side = h("div", { class: "topo-detail" });
  const changesBox = h("div", { class: "topo-changes" });
  const aside = h("aside", { class: "op-side topo-side" },
    h("div", { class: "op-side-head" },
      h("button", { class: "small", title: "Cluster overview", onclick: () => select({ t: "cluster" }) }, "Overview"),
      h("span", { class: "grow" }),
      h("button", { class: "small icon", title: "Hide this panel (Show panel in the toolbar brings it back)", onclick: () => setSide(false) }, "⟩")),
    side, changesBox);

  const el = h("div", { class: "topology op-split" },
    h("div", { class: "topo-main" }, toolbar, traceBar, h("div", { class: "topo-stage" }, canvas, empty, status), legend),
    aside);
  function setSide(show: boolean) {
    store.set("side", show ? "1" : "0");
    el.classList.toggle("side-hidden", !show);
    sideBtn.textContent = show ? "Hide panel" : "Show panel";
    sideBtn.title = show ? "Hide the side panel to give the drawing the whole width" : "Show the side panel: the selection's details";
    // the drawing changed width: fit it again (not on start, before a graph)
    if (graph) { fitted = false; fit(); }
  }
  setSide(store.get("side", "1") === "1");

  // pan and zoom
  let drag: { x: number; y: number; vx: number; vy: number; moved: boolean } | null = null;
  svg.addEventListener("wheel", (e: WheelEvent) => {
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k = Math.min(4, Math.max(0.15, view.k * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    view = { k, x: mx - (mx - view.x) * (k / view.k), y: my - (my - view.y) * (k / view.k) };
    applyView();
  }, { passive: false });
  svg.addEventListener("mousedown", (e: MouseEvent) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
  });
  window.addEventListener("mousemove", (e: MouseEvent) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    view.x = drag.vx + dx; view.y = drag.vy + dy;
    applyView();
  });
  window.addEventListener("mouseup", () => { setTimeout(() => { drag = null; }, 0); });
  const clicked = (fn: () => void) => (e: Event) => { e.stopPropagation(); if (drag?.moved) return; fn(); };
  svg.addEventListener("click", () => { if (!drag?.moved) select({ t: "cluster" }); });
  // picking a trace's ends: a click on a highlighted host or port picks it
  // (before the element's own click); a summed-up crowd or a collapsed group
  // still opens; a click on nothing stops picking
  svg.addEventListener("click", (e: MouseEvent) => {
    if (!pick || drag?.moved) return;
    const t = e.target as Element;
    const k = t.closest("[data-pick]")?.getAttribute("data-pick") ?? "";
    if (k.startsWith("c:") || (!k && t.closest(".topo-gnode, .topo-group-label.toggle, .topo-group-tab"))) return;
    e.stopPropagation();
    if (k) pickAt(k);
    else if (!t.closest(".topo-dev, .topo-port, .topo-link, .topo-over > *")) stopPicking();
  }, true);
  window.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !pick || !el.isConnected || el.closest("[hidden]")) return;
    stopPicking();
  });

  function applyView() {
    layer.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`);
    layer.querySelectorAll<SVGGElement>(".topo-group-tab").forEach(tabScale);
  }
  // tabScale enlarges a group name tab, from its anchor (bottom left), so its
  // text stays at least TAB_MIN_PX tall on screen
  function tabScale(t: SVGGElement) {
    const f = Math.max(1, TAB_MIN_PX / (TAB_FONT * view.k)), x = t.dataset.ax, y = t.dataset.ay;
    if (f === 1) t.removeAttribute("transform");
    else t.setAttribute("transform", `translate(${x},${y}) scale(${f}) translate(${-Number(x)},${-Number(y)})`);
  }

  // ----- data -----
  function load(): Promise<void> {
    // one at a time per cluster; one for a cluster no longer shown is dropped
    if (inflight && inflightGen === gen) return inflight;
    const my = gen;
    inflightGen = my;
    inflight = loadNow(my);
    return inflight;
  }
  async function loadNow(my: number) {
    if (!graph) status.textContent = "Loading…";
    status.classList.add("busy");
    try {
      // the server answers "unchanged" when its watch saw no change since our revision
      const r = await opApi.topology(ctx.options(), nsSel.value, graph && revNs === nsSel.value ? revision : "");
      if (my !== gen) return; // another cluster since
      revision = r.revision;
      revNs = nsSel.value;
      context = r.context;
      if (r.unchanged || !r.graph) {
        status.textContent = `${context} · ${isoTime(r.time)}`;
        return;
      }
      for (const d of r.graph.devices) namespaces.add(d.namespace);
      for (const x of r.graph.resources) namespaces.add(x.namespace);
      fillNamespaces();
      diff(r.graph);
      graph = r.graph;
      status.textContent = `${context} · ${isoTime(r.time)}`;
      fillKeys();
      draw();
      renderSide();
    } catch (e) {
      if (my !== gen) return;
      status.textContent = "";
      if (!graph) { empty.hidden = false; empty.textContent = errText(e); canvas.hidden = true; }
      else toast("Topology: " + errText(e), "err");
    } finally {
      if (inflightGen === my) {
        inflight = null;
        status.classList.remove("busy");
        schedule();
      }
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (liveChk.checked) timer = window.setTimeout(() => { if (el.isConnected && !el.closest("[hidden]") && !document.hidden) load(); else schedule(); }, 10_000);
  }

  // label keys present on Devices, offered in the key inputs; the first load
  // picks a grouping key when none is set
  function fillKeys() {
    if (!graph) return;
    const keys = new Set<string>();
    for (const d of graph.devices) for (const k of Object.keys(d.labels ?? {})) keys.add(k);
    clear(keyList);
    for (const k of [...keys].sort()) keyList.append(h("option", { value: k }));
    if (!store.get("groupKey") && !groupKey.value) {
      const guess = [...keys].find((k) => /(^|\/)(site|az|zone|pod)$/.test(k)) ?? (keys.has("topology.kubernetes.io/zone") ? "topology.kubernetes.io/zone" : "");
      groupKey.value = guess;
      // saved, so the cluster list groups the same way
      if (guess) { store.set("groupKey", guess); ctx.groupingChanged?.(); }
    }
    if (!store.get("bgwKey") && !bgwKey.value) bgwKey.value = [...keys].find((k) => /(^|\/)bgw$/.test(k)) ?? "";
    // the role label: when the one set names no known role on any Device (an
    // inventory with its own labels), the label whose values name the most
    // roles (spine, border, aggregation, leaf, ToR, …); saved for this cluster
    const known = (k: string) => new Set(graph!.devices.map((d) => normRole(label(d, k))).filter((r) => ROLE_ORDER.includes(r)));
    if (!known(roleKey.value.trim()).size) {
      const best = [...keys].filter((k) => /role/i.test(k)).map((k) => ({ k, n: known(k).size })).filter((x) => x.n)
        .sort((a, b) => b.n - a.n || a.k.localeCompare(b.k))[0];
      if (best) { roleKey.value = best.k; store.set("roleKey", best.k); }
    }
    // segments offered in the VNI picker
    const want = vniSel.value || store.get("vni");
    clear(vniSel);
    vniSel.append(h("option", { value: "" }, `all VNIs (${graph.segments.length})`),
      ...graph.segments.map((sg) => h("option", { value: sg.id }, `${sg.vni} ${sg.type}${sg.vrf ? " " + sg.vrf : ""}`)));
    vniSel.value = graph.segments.some((sg) => sg.id === want) ? want : "";
  }

  // fingerprints of every element, to show what changed between loads
  function prints(g: TopoGraph): Map<string, string> {
    const m = new Map<string, string>();
    for (const d of g.devices) {
      m.set("dev:" + d.id, JSON.stringify([d.ready, d.paused, d.phase, d.hostname, d.firmware, d.ports.length, d.logical.map((p) => p.name)]));
      for (const p of [...d.ports, ...d.logical]) {
        if (!p.iface) continue;
        const f = p.iface;
        m.set(`port:${d.id}|${p.name}`, JSON.stringify([f.adminState, f.operational, f.ready, f.ipv4, f.ipv6, f.mtu, f.description, f.paused]));
      }
    }
    for (const l of g.links) m.set("link:" + l.id, l.state);
    for (const x of g.sessions) m.set("sess:" + x.id, JSON.stringify([x.state, x.a.state, x.b.state]));
    for (const x of g.segments) m.set("seg:" + x.id, JSON.stringify(x.members.map((mm) => [mm.device, mm.ready, mm.ports])));
    for (const r of g.resources) m.set("res:" + r.id, JSON.stringify([r.spec, r.ready, r.paused]));
    return m;
  }

  function describe(key: string, g: TopoGraph, full = false): string {
    const [t, rest] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    if (t === "dev") return `Device ${rest}`;
    if (t === "port") { const [d, p] = rest.split("|"); return `${d.split("/")[1]} ${p}`; }
    if (t === "link") { const l = g.links.find((x) => x.id === rest); return l ? `link ${epText(l.a)} — ${epText(l.b)}${l.state ? ": " + l.state : ""}` : "link"; }
    if (t === "sess") { const x = g.sessions.find((y) => y.id === rest); return x ? `${protoLabel(x.proto)} ${nodeName(x.a.node)} — ${nodeName(x.b.node)}: ${x.state}` : "session"; }
    if (t === "seg") return `VNI ${rest.replace("vni:", "")}`;
    if (t === "res") { const r = g.resources.find((x) => x.id === rest); if (r) return resText(r, g, full); }
    return rest.replace(/\/[^/]+\//, " ");
  }

  // An operator object in the change log: kind and name, and what it belongs
  // to, so objects with generated names (underlay-<hash>) can be told apart:
  // "OSPF underlay-d21358a2… (from EVPNInterconnect dci-az2, on cis-az2-leaf01)".
  // Short: a long hash in the name is cut to 8 characters.
  function resText(r: TopoResource, g: TopoGraph, full: boolean): string {
    const name = full ? r.name : r.name.replace(/([0-9a-f]{8})[0-9a-f]{8,}$/, "$1…");
    const dev = r.device ? (g.devices.find((d) => d.id === r.device)?.name ?? r.device.split("/").pop()) : "";
    const parts = [r.owner ? `from ${r.owner.kind ?? "?"} ${r.owner.name}` : "", dev ? `on ${dev}` : ""].filter(Boolean);
    return `${r.kind} ${name}` + (parts.length ? ` (${parts.join(", ")})` : "");
  }

  function diff(next: TopoGraph) {
    const np = prints(next);
    if (fingerprints) {
      const now = Date.now();
      const prevGraph = graph!;
      // the full text (whole names) shows on hover
      const note = (what: string, k: string, g: TopoGraph) => recent.unshift({ time: new Date(), text: what + " " + describe(k, g), full: what + " " + describe(k, g, true), key: k });
      for (const [k, v] of np) {
        const old = fingerprints.get(k);
        if (old === undefined) { changed.set(k, now); note("added", k, next); }
        else if (old !== v) { changed.set(k, now); note("changed", k, next); }
      }
      for (const k of fingerprints.keys()) {
        if (!np.has(k)) note("removed", k, prevGraph);
      }
      recent.splice(40);
    }
    fingerprints = np;
  }
  const isNew = (key: string) => (changed.get(key) ?? 0) > Date.now() - 8000;

  // groups collapsed in the drawing (an AZ as one box), kept per browser
  const collapsedSet = (): Set<string> => { try { return new Set(JSON.parse(store.get("collapsed", "[]"))); } catch { return new Set(); } };
  function toggleGroup(name: string) {
    const c = collapsedSet();
    if (c.has(name)) c.delete(name); else c.add(name);
    store.set("collapsed", JSON.stringify([...c]));
    fitted = false;
    draw();
  }
  // node ID -> collapsed group it is hidden in (devices, and the hosts under
  // them), or the crowd box it is summed up in
  let hiddenIn = new Map<string, string>();
  // crowds shown one box per neighbor (by crowd ID); the others are one box
  let openCrowds = new Set<string>();
  let crowdIds: string[] = [];
  // the direction drawn last (link curves and arcs follow it)
  let lrNow = false;
  // the boxes drawn last, which lines go around
  let obstacles: Placed[] = [];
  // where a node's lines without a port (sessions, tunnels, a link to a port
  // nobody knows) meet it: one point on the side facing the other end
  let anchorFor: (me: string, other: string) => PortAt | null = () => null;

  // ----- layout and drawing -----
  const label = (d: TopoDevice, key: string) => (key ? d.labels?.[key] ?? "" : "");
  // a Device's role: its role label, else a role word in its name
  // ("az1-spine02", "bl-leaf1"), else ""
  const roleOf = (d: TopoDevice) => {
    const r = normRole(label(d, roleKey.value.trim()));
    if (r && ROLE_ORDER.includes(r)) return r;
    // a role word in the name (site1-sw01a-spine-mgmt, leaf01)
    const words = d.name.toLowerCase().split(/[^a-z]+/);
    if (words.some((w) => w === "superspine" || w === "ss")) return "superspine";
    for (const w of words) if (ROLE_ORDER.includes(normRole(w)) && normRole(w) !== "host") return normRole(w);
    return r;
  };
  const roleRank = (r: string) => { const i = ROLE_ORDER.indexOf(r.toLowerCase()); return i >= 0 ? i : r ? 50 : 60; };
  const isBgw = (d: TopoDevice) => { if (d.overlay?.bgw) return true; const v = label(d, bgwKey.value.trim()); return !!v && v !== "false"; };
  // devOrder: the order of devices within a row (column): role, then vendor,
  // platform, provider and name, so devices of a kind sit together; unknown
  // vendors and platforms after the known ones
  const devOrder = (a: TopoDevice, b: TopoDevice) => {
    const ka = sortKey(a), kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) { const c = typeof ka[i] === "number" ? (ka[i] as number) - (kb[i] as number) : (ka[i] as string).localeCompare(kb[i] as string); if (c) return c; }
    return 0;
  };
  const sortKey = (d: TopoDevice): (number | string)[] => {
    const pl = platformOf(d);
    return [flatDev.has(d.id) ? 0 : roleRank(roleOf(d)), pl.vendor ? 0 : 1, pl.vendor.toLowerCase(), pl.os ? 0 : 1, pl.os, shortProvider(d.provider ?? ""), d.name];
  };
  // segments drawn in the overlay layer
  const shownSegs = (g: TopoGraph) => g.segments.filter((sg) => !vniSel.value || sg.id === vniSel.value);
  // the ports carrying a shown segment's VLAN: "device|port"
  function carryPorts(g: TopoGraph): Set<string> {
    const out = new Set<string>();
    for (const sg of shownSegs(g)) for (const m of sg.members) for (const p of m.ports ?? []) out.add(m.device + "|" + p);
    return out;
  }
  // tunnels: one per VTEP pair, with every shown VNI both carry. The server
  // decides which pairs have one (within an EVPN domain, or between border
  // gateways); this merges them across VNIs.
  function tunnels(g: TopoGraph, segs = shownSegs(g)): Tunnel[] {
    const by = new Map<string, Tunnel>();
    for (const sg of segs) {
      for (const x of sg.tunnels) {
        const id = x.a + "--" + x.b;
        const t = by.get(id) ?? by.set(id, { id, a: x.a, b: x.b, vnis: [], state: "up", kind: x.kind }).get(id)!;
        t.vnis.push(sg.vni);
        if (!x.ready) t.state = "down";
      }
    }
    return [...by.values()];
  }
  const shown = (p: TopoPort, linked: Set<string>, d: TopoDevice) => unusedChk.checked || !!p.iface || linked.has(d.id + "|" + p.name);

  function draw() {
    clear(layer);
    // picking a trace's ends: what can be clicked instead of the highlight
    pickables = pickTargets();
    svg.classList.toggle("picking", !!pick);
    hl = pick ? null : computeHL();
    svg.classList.toggle("dim", !!hl);
    const lay = layer_();
    svg.dataset.layer = lay;
    vniLabel.hidden = lay !== "overlay";
    renderLegend();
    if (!graph) return;
    const g = graph;
    carrying = lay === "overlay" ? carryPorts(g) : new Set();
    empty.hidden = g.devices.length > 0;
    canvas.hidden = g.devices.length === 0;
    if (!g.devices.length) { empty.textContent = "No Devices in this cluster."; return; }
    // left to right: tiers are columns, devices tall cards with their ports on
    // the sides; top down: tiers are rows, ports on the top and bottom edges
    const lr = dirSel.value === "lr";
    lrNow = lr;
    const sumUp = crowdChk.checked;

    const linkedPorts = new Set<string>();
    for (const l of g.links) { linkedPorts.add(l.a.node + "|" + l.a.port); linkedPorts.add(l.b.node + "|" + l.b.port); }

    // groups -> tiers -> devices
    const gk = groupKey.value.trim(), rk = roleKey.value.trim();
    const groups = new Map<string, TopoDevice[]>();
    for (const d of g.devices) {
      const k = gk ? label(d, gk) || "(no " + gk.split("/").pop() + ")" : "";
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(d);
    }
    const groupNames = [...groups.keys()].sort((a, b) => (a.startsWith("(no ") ? 1 : 0) - (b.startsWith("(no ") ? 1 : 0) || a.localeCompare(b));
    // top down: ports sit further apart when their addresses are shown under them
    const pw = ipChk.checked ? 100 : PW;
    const pos = new Map<string, Placed>();
    const groupBox: { name: string; x: number; y: number; w: number; h: number }[] = [];
    const devGroup = new Map<string, number>();
    // Tiers, shared by every group so a row (column) means the same everywhere:
    // super spines (and unmanaged boxes joining sites or spines, a DCI router),
    // spines, leaves and border gateways, hosts. Other roles go in a strip
    // under their group (see aside).
    // A group whose devices have no links (a test lab without Interfaces or
    // LLDP) has no fabric to draw: its devices share one row (column), in
    // vendor, platform, provider and name order, whatever their role.
    const linked = new Set(g.links.flatMap((l) => [l.a.node, l.b.node]));
    flatDev = new Set([...groups.values()].filter((ds) => !ds.some((d) => linked.has(d.id))).flat().map((d) => d.id));
    const tierOf = (d: TopoDevice) => {
      if (flatDev.has(d.id)) return 2;
      const r = roleOf(d);
      if (r === "superspine" || r === "super-spine") return 0;
      if (r === "spine") return 1;
      if (r === "server" || r === "host") return 4;
      const rank = roleRank(r);
      return rank < 50 || isBgw(d) ? 2 : 3;
    };
    // A device of a role the layout doesn't know (tier 3) has no column in
    // the fabric: it sits in a strip under its group, below the hosts, a row
    // per platform like a group without links.
    const aside = (d: TopoDevice) => tierOf(d) === 3;
    const groupOf = (d: TopoDevice) => (gk ? label(d, gk) || "(no " + gk.split("/").pop() + ")" : "");
    const devById = new Map(g.devices.map((d) => [d.id, d]));
    const peersOf = (id: string) => [...new Set(g.links.filter((l) => l.a.node === id || l.b.node === id).map((l) => (l.a.node === id ? l.b.node : l.a.node)))];
    // A neighbor linked only to leaves of one group (a host, single or
    // dual-homed) sits next to them in the host tier; one linked to leaves or
    // border gateways of several groups (a DCI router) sits between those
    // groups, level with them; others (a core above the spines) go in the
    // first tier.
    const hostOf = new Map<string, string[]>();
    const betweenAfter = new Map<number, TopoExternal[]>();
    const between = new Set<string>();
    // a neighbor without a link (a BGP peer address) means nothing in the
    // physical layer; the others draw it with its sessions
    const linkedNodes = new Set(g.links.flatMap((l) => [l.a.node, l.b.node]));
    const offLayer = (e: TopoExternal) => lay === "physical" && !linkedNodes.has(e.id);
    for (const e of g.externals) {
      const ds = peersOf(e.id).map((id) => devById.get(id));
      if (!ds.length || !ds.every((d) => d && tierOf(d) >= 2 && !aside(d))) continue;
      const gs = [...new Set(ds.map((d) => groupNames.indexOf(groupOf(d!))))].sort((a, b) => a - b);
      if (gs.length === 1) { hostOf.set(e.id, ds.map((d) => d!.id)); continue; }
      between.add(e.id);
      (betweenAfter.get(gs[0]) ?? betweenAfter.set(gs[0], []).get(gs[0])!).push(e);
    }
    // The neighbors on each set of switches. With "Sum up crowds", more than
    // CROWD of them (servers, NICs LLDP knows only by MAC address) are one box
    // with a count until opened.
    const under = new Map<string, TopoExternal[]>();
    for (const e of g.externals) { const ds = hostOf.get(e.id); if (ds) { const k = [...ds].sort().join(","); (under.get(k) ?? under.set(k, []).get(k)!).push(e); } }
    const isMac = (n: string) => /^([0-9a-f]{4}\.){2}[0-9a-f]{4}$|^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(n);
    const crowds: Crowd[] = [];
    const hostItems = new Map<string, (TopoExternal | Crowd)[]>();
    for (const [k, es] of under) {
      const items: (TopoExternal | Crowd)[] = [];
      for (const mac of [false, true]) {
        const part = es.filter((e) => isMac(e.name) === mac).sort((a, b) => a.name.localeCompare(b.name));
        const id = `crowd:${k}:${mac ? "mac" : "named"}`;
        if (sumUp && part.length > CROWD && !openCrowds.has(id)) {
          const c: Crowd = { id, key: k, mac, members: part };
          crowds.push(c);
          items.push(c);
        } else items.push(...part);
      }
      hostItems.set(k, items);
    }
    crowdIds = !sumUp ? [] : [...under].flatMap(([k, es]) => [false, true].filter((mac) => es.filter((e) => isMac(e.name) === mac).length > CROWD).map((mac) => `crowd:${k}:${mac ? "mac" : "named"}`));
    // a switch's ports into a summed-up crowd are one bundle ("×18"), with one
    // line to the crowd's box instead of one per port
    const crowdOfMember = new Map<string, Crowd>();
    for (const c of crowds) for (const e of c.members) crowdOfMember.set(e.id, c);
    const bundled = new Map<string, Crowd>(); // "device|port" -> crowd
    for (const l of g.links) {
      for (const [me, other] of [[l.a, l.b], [l.b, l.a]] as const) {
        const c = crowdOfMember.get(other.node);
        if (c && devById.has(me.node)) bundled.set(me.node + "|" + me.port, c);
      }
    }
    const bundlesOf = (d: TopoDevice) => [...new Set(d.ports.filter((p) => bundled.has(d.id + "|" + p.name)).map((p) => bundled.get(d.id + "|" + p.name)!))];

    const used = new Set<number>(g.devices.filter((d) => !aside(d)).map(tierOf));
    if (g.externals.some((e) => !hostOf.has(e.id) && !between.has(e.id) && !offLayer(e))) used.add(0);
    if (between.size) used.add(2);
    if (hostOf.size) used.add(4);
    if (!used.size) used.add(2);
    const tiers = [...used].sort((a, b) => a - b);
    // the first tier a group's fabric (devices outside the strip) uses
    const firstTier = (devs: TopoDevice[]) => { const ts = devs.filter((d) => !aside(d)).map(tierOf); return ts.length ? Math.min(...ts) : tiers[0]; };

    // ----- what a device card holds, and its size -----
    // the tier a node is drawn in: a port faces its peer, up (left) towards a
    // lower tier, down (right) otherwise
    const nodeTier = (id: string) => { const d = devById.get(id); if (d) return tierOf(d); if (hostOf.has(id)) return 4; if (between.has(id)) return 2; return 0; };
    const portPeer = new Map<string, string>();
    for (const l of g.links) { portPeer.set(l.a.node + "|" + l.a.port, l.b.node); portPeer.set(l.b.node + "|" + l.b.port, l.a.node); }
    // Left to right, a strip's cards sit side by side: a port to another card
    // of the strip faces it (left when it is further left in its platform's
    // row, as flatGrid lays them out), so the line goes around the cards in
    // between instead of along the row through them.
    const stripCol = new Map<string, number>();
    const stripRows = new Map<string, TopoDevice[]>();
    for (const d of g.devices.filter(aside).sort(devOrder)) { const k = groupOf(d) + "|" + platformOf(d).label; (stripRows.get(k) ?? stripRows.set(k, []).get(k)!).push(d); }
    for (const ds of stripRows.values()) ds.forEach((d, i) => stripCol.set(d.id, i));
    const towardLower = (d: TopoDevice, port: string) => {
      const p = portPeer.get(d.id + "|" + port);
      if (p === undefined) return false;
      if (lr && stripCol.has(d.id) && stripCol.has(p)) return stripCol.get(p)! < stripCol.get(d.id)!;
      return nodeTier(p) < tierOf(d);
    };
    const portsOf = (d: TopoDevice) => d.ports.filter((pt) => shown(pt, linkedPorts, d) && !bundled.has(d.id + "|" + pt.name));
    // the side a node's lines without a port leave from, like its ports: up
    // (left) towards a lower tier, down (right) otherwise
    const sideTo = (me: string, other: string) => (nodeTier(other) < nodeTier(me) ? -1 : 1);
    // devices with such lines in this layer get a point for them on that side,
    // in the middle of its ports
    const portless: [string, string][] = [
      ...(lay === "underlay" ? g.sessions.filter((x) => x.proto === "bgp" && !overlaySess(x)) : lay === "overlay" ? g.sessions.filter(overlaySess) : [])
        .map((x): [string, string] => [x.a.node, x.b.node]),
      ...(lay === "overlay" ? tunnels(g).map((t): [string, string] => [t.a, t.b]) : []),
      ...g.links.filter((l) => [l.a, l.b].some((e) => { const d = devById.get(e.node); return d && !d.ports.some((pt) => pt.name === e.port); }))
        .map((l): [string, string] => [l.a.node, l.b.node]),
    ];
    const anchorSides = new Map<string, Set<number>>();
    for (const [a, b] of portless) for (const [me, o] of [[a, b], [b, a]]) if (devById.has(me)) (anchorSides.get(me) ?? anchorSides.set(me, new Set()).get(me)!).add(sideTo(me, o));
    const anchors = (d: TopoDevice, side: number) => (anchorSides.get(d.id)?.has(side) ? 1 : 0);
    const subText = (d: TopoDevice) => [isBgw(d) ? "BGW" : label(d, rk), d.model].filter(Boolean).join(" · ");
    const linesOf = new Map(g.devices.map((d) => [d.id, cardLines(d, linkedPorts)]));
    const keyW = (d: TopoDevice) => Math.max(0, ...linesOf.get(d.id)!.filter((l) => l.v).map((l) => l.k.length));
    const textW = (d: TopoDevice) => {
      const kw = keyW(d);
      const line = Math.max(0, ...linesOf.get(d.id)!.map((l) => (l.v ? kw + 2 + l.v.length : l.k.length)));
      return 28 + Math.max((d.name.length + 3) * 7.4 + tagW(platformOf(d)) + 8, subText(d).length * CH, provText(d).length * CH, line * CH) + (lr ? 24 : 0);
    };
    const linesH = (d: TopoDevice) => 50 + LINE_H + linesOf.get(d.id)!.length * LINE_H + 8;
    const sideCount = (d: TopoDevice) => {
      const ps = portsOf(d); const lo = ps.filter((pt) => towardLower(d, pt.name)).length;
      return Math.max(lo + anchors(d, -1), ps.length - lo + bundlesOf(d).length + anchors(d, 1));
    };
    const wOf = new Map(g.devices.map((d) => [d.id, lr ? Math.max(CARD_W, textW(d))
      : Math.max(BOX_MIN, (portsOf(d).length + 2 * bundlesOf(d).length + anchors(d, -1) + anchors(d, 1)) * pw + 20, textW(d))]));
    const hOf = new Map(g.devices.map((d) => [d.id, lr ? Math.max(BOX_H, linesH(d), sideCount(d) * PSTEP + 16) : Math.max(BOX_H, linesH(d))]));
    const boxW = (d: TopoDevice) => wOf.get(d.id)!, boxH = (d: TopoDevice) => hOf.get(d.id)!;
    const EXT = lr ? { w: 170, h: 44 } : { w: 150, h: BOX_H };

    const collapsed = gk ? collapsedSet() : new Set<string>();
    hiddenIn = new Map();
    const hostRow: Placed[] = [];
    const openRuns: { id: string; n: number; x: number; y: number }[] = [];
    const tops: Placed[] = [];
    const topRow: { e: TopoExternal; c: number }[] = [];
    const centre = (ids: string[]) => { const ps = ids.map((id) => pos.get(id)).filter((p): p is Placed => !!p); return ps.length ? ps.reduce((s, p) => s + (lr ? p.y + p.h / 2 : p.x + p.w / 2), 0) / ps.length : NaN; };
    // items in a row (column) pushed apart where they overlap
    const spread = (items: Placed[], gap: number) => {
      const k: "x" | "y" = lr ? "y" : "x", n: "w" | "h" = lr ? "h" : "w";
      items.sort((a, b) => a[k] - b[k]);
      for (let i = 1; i < items.length; i++) items[i][k] = Math.max(items[i][k], items[i - 1][k] + items[i - 1][n] + gap);
    };
    const hideCrowd = (it: TopoExternal | Crowd, p: Placed) => { if ("members" in it) for (const e of it.members) { pos.set(e.id, p); hiddenIn.set(e.id, it.id); } };
    const crowdRun = (k: string) => [false, true].map((mac) => ({ id: `crowd:${k}:${mac ? "mac" : "named"}`, n: (under.get(k) ?? []).filter((e) => isMac(e.name) === mac).length }))
      .filter((r) => sumUp && openCrowds.has(r.id) && r.n > CROWD);

    // flatGrid places a group without links (flatDev) as a grid: a row per
    // platform (vendor and OS), each ordered by provider and name; columns as
    // wide as the widest card, hgap and vgap apart. Returns the grid's size.
    const flatGrid = (devs: TopoDevice[], gi: number, x0: number, y0: number, hgap = 30, vgap = 24) => {
      const rows = new Map<string, TopoDevice[]>();
      for (const d of [...devs].sort(devOrder)) { const k = platformOf(d).label; (rows.get(k) ?? rows.set(k, []).get(k)!).push(d); }
      const cw = Math.max(...devs.map(boxW));
      let y = y0, cols = 0;
      for (const ds of rows.values()) {
        ds.forEach((d, i) => { pos.set(d.id, { x: x0 + i * (cw + hgap), y, w: boxW(d), h: boxH(d) }); devGroup.set(d.id, gi); });
        y += Math.max(...ds.map(boxH)) + vgap;
        cols = Math.max(cols, ds.length);
      }
      return { w: cols * (cw + hgap) - hgap, h: y - vgap - y0 };
    };
    // the width flatGrid will take, before placing anything
    const gridW = (devs: TopoDevice[], hgap = 30) => {
      if (!devs.length) return 0;
      const n = new Map<string, number>();
      for (const d of devs) { const k = platformOf(d).label; n.set(k, (n.get(k) ?? 0) + 1); }
      return Math.max(...n.values()) * (Math.max(...devs.map(boxW)) + hgap) - hgap;
    };

    if (!lr) {
      // ----- top down -----
      let x = 0;
      const tierHs = new Map(tiers.map((t) => [t, t === 4 ? BOX_H : Math.max(BOX_H, ...g.devices.filter((d) => tierOf(d) === t).map(boxH))]));
      const tierY = (t: number) => { let y = 40; for (const u of tiers) { if (u === t) return y; y += tierHs.get(u)! + ROW_GAP; } return y; };
      const hostRows = (devIds: Set<string>) => Math.max(0, ...[...hostItems].filter(([k]) => k.split(",").some((d) => devIds.has(d))).map(([, it]) => Math.ceil(it.length / COLS)));
      const placeBetween = (gi: number) => {
        const es = (betweenAfter.get(gi) ?? []).sort((a, b) => a.name.localeCompare(b.name));
        for (const e of es) { pos.set(e.id, { x, y: tierY(2), w: EXT.w, h: EXT.h }); x += EXT.w + 30; }
        if (es.length) x += COL_GAP - 30;
      };
      groupNames.forEach((gn, gi) => {
        const devs = groups.get(gn)!;
        const hostsHere = [...hostOf].filter(([, ds]) => ds.some((d) => devs.some((x) => x.id === d))).map(([e]) => e);
        if (collapsed.has(gn)) {
          const t = firstTier(devs);
          const box = { x: x + GROUP_PAD, y: tierY(t), w: 230, h: GBOX_H };
          pos.set("grp:" + gn, box);
          for (const d of devs) { pos.set(d.id, box); devGroup.set(d.id, gi); hiddenIn.set(d.id, gn); }
          for (const e of hostsHere) { pos.set(e, box); hiddenIn.set(e, gn); }
          groupBox.push({ name: gn, x, y: box.y - 40, w: box.w + GROUP_PAD * 2, h: GBOX_H + 70 });
          x += box.w + GROUP_PAD * 2 + COL_GAP;
          placeBetween(gi);
          return;
        }
        if (devs.every((d) => flatDev.has(d.id) || aside(d))) {
          const y0 = tierY(tiers[0]);
          const r = flatGrid(devs, gi, x + GROUP_PAD, y0);
          groupBox.push({ name: gn, x, y: y0 - 40, w: r.w + GROUP_PAD * 2, h: r.h + 70 });
          x += r.w + GROUP_PAD * 2 + COL_GAP;
          placeBetween(gi);
          return;
        }
        const strip = devs.filter(aside);
        const rows = new Map<number, TopoDevice[]>();
        for (const d of devs) { if (aside(d)) continue; const t = tierOf(d); (rows.get(t) ?? rows.set(t, []).get(t)!).push(d); }
        const ts = [...rows.keys()].sort((a, b) => a - b);
        const rowW = ts.map((t) => rows.get(t)!.reduce((w, d) => w + boxW(d) + 30, -30));
        // hosts under their leaves: the group is at least as wide as they are
        const ids = new Set(devs.map((d) => d.id));
        const hostW = [...hostItems].filter(([k]) => k.split(",").some((d) => ids.has(d))).reduce((w, [, it]) => w + Math.min(it.length, COLS) * (130 + HGAP), 0) - HGAP;
        const gw = Math.max(...rowW, hostW, gridW(strip, STRIP_H)) + GROUP_PAD * 2;
        ts.forEach((t, ti) => {
          // border, aggregation, leaf, ToR from left to right, each by name
          const ds = rows.get(t)!.sort(devOrder);
          let cx = x + GROUP_PAD + (gw - GROUP_PAD * 2 - rowW[ti]) / 2;
          for (const d of ds) {
            pos.set(d.id, { x: cx, y: tierY(t), w: boxW(d), h: boxH(d) });
            devGroup.set(d.id, gi);
            cx += boxW(d) + 30;
          }
        });
        const top = tierY(ts[0]) - 40;
        const last = ts[ts.length - 1];
        let bottom = (hostsHere.length ? tierY(4) + (hostRows(ids) - 1) * (BOX_H + WRAP_GAP) + BOX_H : tierY(last) + tierHs.get(last)!) + 30;
        // the strip under everything
        if (strip.length) bottom += ROW_GAP - 30 + flatGrid(strip, gi, x + GROUP_PAD, bottom - 30 + ROW_GAP, STRIP_H, ROW_GAP).h + 30;
        groupBox.push({ name: gn, x, y: top, w: gw, h: bottom - top });
        x += gw + COL_GAP;
        placeBetween(gi);
      });
      // hosts in the host tier, under the leaves they hang off, side by side
      // when several share them, in rows of COLS
      for (const [k, items] of hostItems) {
        const es = under.get(k)!;
        const cx = centre(k.split(","));
        if (Number.isNaN(cx) || es.every((e) => hiddenIn.has(e.id))) continue;
        const w = 130, gap = HGAP, cols = Math.min(items.length, COLS), span = cols * w + (cols - 1) * gap;
        items.forEach((it, i) => {
          const p = { x: cx - span / 2 + (i % COLS) * (w + gap), y: tierY(4) + Math.floor(i / COLS) * (BOX_H + WRAP_GAP), w, h: BOX_H };
          pos.set(it.id, p);
          hideCrowd(it, p);
          hostRow.push(p);
        });
        for (const r of crowdRun(k)) openRuns.push({ ...r, x: cx - span / 2, y: tierY(4) + Math.ceil(items.length / COLS) * (BOX_H + WRAP_GAP) - WRAP_GAP + 14 });
      }
      // the first tier: centred over what each box links to
      for (const e of g.externals) {
        if (hostOf.has(e.id) || between.has(e.id) || offLayer(e)) continue;
        const c = centre(peersOf(e.id));
        const p = { x: (Number.isNaN(c) ? x + 75 : c) - EXT.w / 2, y: tierY(0), w: EXT.w, h: EXT.h };
        pos.set(e.id, p);
        tops.push(p);
      }
      const superDevs = g.devices.filter((d) => tierOf(d) === 0 && !hiddenIn.has(d.id)).map((d) => pos.get(d.id)!);
      spread(tops, 30);
      for (const p of tops) for (const q of superDevs) if (p.x < q.x + q.w + 30 && q.x < p.x + p.w + 30) p.x = q.x + q.w + 30;
      // each row of hosts on its own: rows don't push each other sideways
      const byRow = new Map<number, Placed[]>();
      for (const p of new Set(hostRow)) (byRow.get(p.y) ?? byRow.set(p.y, []).get(p.y)!).push(p);
      for (const row of byRow.values()) spread(row, HGAP);
    } else {
      // ----- left to right -----
      const colGap = ipChk.checked ? 300 : 170;
      const colWs = new Map(tiers.map((t) => [t, t === 4 || t === 0 ? EXT.w : Math.max(EXT.w, ...g.devices.filter((d) => tierOf(d) === t).map(boxW))]));
      const tierX = (t: number) => { let x = 40; for (const u of tiers) { if (u === t) return x; x += colWs.get(u)! + colGap; } return x; };
      const GAP = 24, HOSTGAP = 10;
      let y = 40;
      const placeBetween = (gi: number) => {
        const es = (betweenAfter.get(gi) ?? []).sort((a, b) => a.name.localeCompare(b.name));
        for (const e of es) { pos.set(e.id, { x: tierX(2) + (colWs.get(2)! - EXT.w) / 2, y, w: EXT.w, h: EXT.h }); y += EXT.h + 20; }
        if (es.length) y += GROUP_GAP;
      };
      groupNames.forEach((gn, gi) => {
        const devs = groups.get(gn)!;
        const ids = new Set(devs.map((d) => d.id));
        const hostsHere = [...hostOf].filter(([, ds]) => ds.some((d) => ids.has(d))).map(([e]) => e);
        const top = y, start = y + (gk ? 40 : 0);
        const tmin = firstTier(devs);
        if (collapsed.has(gn)) {
          const box = { x: tierX(tmin), y: start, w: CARD_W, h: GBOX_H };
          pos.set("grp:" + gn, box);
          for (const d of devs) { pos.set(d.id, box); devGroup.set(d.id, gi); hiddenIn.set(d.id, gn); }
          for (const e of hostsHere) { pos.set(e, box); hiddenIn.set(e, gn); }
          groupBox.push({ name: gn, x: box.x - GROUP_PAD, y: top, w: box.w + GROUP_PAD * 2, h: start - top + box.h + GROUP_PAD });
          y = start + box.h + GROUP_PAD + GROUP_GAP;
          placeBetween(gi);
          return;
        }
        if (devs.every((d) => flatDev.has(d.id) || aside(d))) {
          const x0 = tierX(tiers[0]);
          const r = flatGrid(devs, gi, x0, start);
          groupBox.push({ name: gn, x: x0 - GROUP_PAD, y: top, w: r.w + GROUP_PAD * 2, h: start - top + r.h + GROUP_PAD });
          y = start + r.h + GROUP_PAD + GROUP_GAP;
          placeBetween(gi);
          return;
        }
        const strip = devs.filter(aside), fabric = devs.filter((d) => !aside(d));
        const cols = new Map<number, TopoDevice[]>();
        for (const d of fabric) { const t = tierOf(d); (cols.get(t) ?? cols.set(t, []).get(t)!).push(d); }
        const colH = (t: number) => cols.get(t)!.reduce((h, d) => h + boxH(d) + GAP, -GAP);
        for (const ds of cols.values()) ds.sort(devOrder);
        const place = (d: TopoDevice, y0: number) => { pos.set(d.id, { x: tierX(tierOf(d)), y: y0, w: boxW(d), h: boxH(d) }); devGroup.set(d.id, gi); };
        // Hosts beside the switches they hang off: a block per set of
        // switches, the blocks top to bottom in the order of their switches.
        // The switches then line up with their blocks, and the other columns
        // (spines) with what they link to.
        const mine = [...hostItems].filter(([k]) => k.split(",").some((d) => ids.has(d)));
        const hostCol = Math.max(-1, ...mine.flatMap(([k]) => k.split(",").map((id) => devById.get(id)).filter((d): d is TopoDevice => !!d).map(tierOf)));
        const anchorCol = cols.get(hostCol) ?? [];
        const rank = new Map(anchorCol.map((d, n) => [d.id, n]));
        const blocks = mine.map(([k, it]) => ({ k, it, first: Math.min(...k.split(",").map((id) => rank.get(id) ?? 1e9)), h: it.length * (EXT.h + HOSTGAP) - HOSTGAP }))
          .sort((a, b) => a.first - b.first || a.k.localeCompare(b.k));
        const blockY = new Map<string, number>();
        let cur = start;
        // each block starts where its switch could start, below the one before
        let swCur = start;
        for (const b of blocks) {
          const sws = anchorCol.filter((d) => b.k.split(",").includes(d.id) && !pos.has(d.id));
          // the block's own switches, stacked, take this much room
          const swH = sws.reduce((h, d) => h + boxH(d) + GAP, -GAP);
          const y0 = Math.max(cur, swCur + Math.max(0, (swH - b.h) / 2));
          blockY.set(b.k, y0);
          // its switches level with it
          let sy = Math.max(swCur, y0 + (b.h - swH) / 2);
          for (const d of sws) { place(d, sy); sy += boxH(d) + GAP; }
          if (sws.length) swCur = sy;
          cur = y0 + b.h + 30;
        }
        // switches of that column without hosts, below
        for (const d of anchorCol) if (!pos.has(d.id)) { place(d, swCur); swCur += boxH(d) + GAP; }
        // the other columns: centred on what they link to, in order
        for (const [t, ds] of [...cols].sort((a, b) => Math.abs(a[0] - hostCol) - Math.abs(b[0] - hostCol))) {
          if (t === hostCol && hostCol >= 0) continue;
          const c = centre(ds.flatMap((d) => peersOf(d.id)).filter((id) => pos.has(id)));
          let y0 = Number.isNaN(c) ? start : Math.max(start, c - colH(t) / 2);
          for (const d of ds) { place(d, y0); y0 += boxH(d) + GAP; }
        }
        const bottoms = [...fabric.map((d) => pos.get(d.id)!.y + boxH(d)), ...blocks.map((b) => blockY.get(b.k)! + b.h)];
        let gh = Math.max(...bottoms) - start;
        for (const b of blocks) {
          const y0 = blockY.get(b.k)!;
          b.it.forEach((it, n) => {
            const p = { x: tierX(4), y: y0 + n * (EXT.h + HOSTGAP), w: EXT.w, h: EXT.h };
            pos.set(it.id, p);
            hideCrowd(it, p);
          });
          for (const r of crowdRun(b.k)) openRuns.push({ ...r, x: tierX(4), y: y0 - 8 });
        }
        let right = hostsHere.length ? tierX(4) + EXT.w : Math.max(...fabric.map((d) => pos.get(d.id)!.x + boxW(d)));
        // the strip under everything
        // (from the second column: under the first, their lines up to it
        // would bend back through its cards)
        if (strip.length) {
          const x0 = tierX(tiers.find((t) => t > tmin && cols.has(t)) ?? tmin);
          const r = flatGrid(strip, gi, x0, start + gh + STRIP_GAP, colGap, STRIP_GAP);
          gh += STRIP_GAP + r.h;
          right = Math.max(right, x0 + r.w);
        }
        groupBox.push({ name: gn, x: tierX(tmin) - GROUP_PAD, y: top, w: right - tierX(tmin) + GROUP_PAD * 2, h: start - top + gh + GROUP_PAD });
        y = start + gh + GROUP_PAD + GROUP_GAP;
        placeBetween(gi);
      });
      // the first column: level with what each box links to
      for (const e of g.externals) {
        if (hostOf.has(e.id) || between.has(e.id) || offLayer(e)) continue;
        const c = centre(peersOf(e.id));
        const p = { x: tierX(0) + (colWs.get(0)! - EXT.w) / 2, y: (Number.isNaN(c) ? y : c) - EXT.h / 2, w: EXT.w, h: EXT.h };
        pos.set(e.id, p);
        tops.push(p);
      }
      const superDevs = g.devices.filter((d) => tierOf(d) === 0 && !hiddenIn.has(d.id)).map((d) => pos.get(d.id)!);
      spread(tops, 20);
      for (const p of tops) for (const q of superDevs) if (p.y < q.y + q.h + 20 && q.y < p.y + p.h + 20) p.y = q.y + q.h + 20;
      spread(tops, 20);
    }

    const portPos = new Map<string, PortAt>();
    // the devices' points for lines without a port: "device|side"
    const anchorPt = new Map<string, PortAt>();
    obstacles = [];

    // group frames
    for (const gb of groupBox) {
      if (!gk) continue;
      const closed = collapsed.has(gb.name);
      // the group's name on a tab sitting on its top left corner; applyView keeps
      // it readable when zoomed out (it grows upwards, away from the cards)
      const text = `${closed ? "▸" : "▾"} ${gb.name}`;
      const tabW = text.length * 11 + 24, ty = gb.y + 1;
      const label = s("g", { class: "topo-group-tab toggle", "data-ax": gb.x, "data-ay": ty }, s("title", {}, closed ? "Expand this group" : "Collapse this group into one box"),
        s("path", { d: `M${gb.x} ${ty} V${ty - TAB_H + 8} Q${gb.x} ${ty - TAB_H} ${gb.x + 8} ${ty - TAB_H} H${gb.x + tabW - 8} Q${gb.x + tabW} ${ty - TAB_H} ${gb.x + tabW} ${ty - TAB_H + 8} V${ty} Z` }),
        s("text", { class: "topo-group-name", x: gb.x + 12, y: ty - 8 }, text));
      tabScale(label);
      label.addEventListener("click", clicked(() => toggleGroup(gb.name)));
      layer.append(s("rect", { class: "topo-group", x: gb.x, y: gb.y, width: gb.w, height: gb.h, rx: 10 }), label);
      if (closed) {
        const devs = groups.get(gb.name) ?? [];
        const ready = devs.filter((d) => d.ready === "True").length;
        const p = pos.get("grp:" + gb.name)!;
        obstacles.push(p);
        const drift = devs.reduce((n, d) => n + (deviceCmp(d)?.fail ?? 0), 0);
        const node = s("g", { class: "topo-dev topo-gnode" + (devs.some((d) => hl?.nodes.has(d.id)) ? " hl" : "") + (ready < devs.length ? " notready" : "") },
          s("title", {}, `${gb.name}: ${devs.map((d) => d.name).join(", ")}\nClick to expand`),
          s("rect", { class: "topo-box", x: p.x, y: p.y, width: p.w, height: p.h, rx: 6 }),
          s("text", { class: "topo-name", x: p.x + 12, y: p.y + 24 }, `▸ ${gb.name}`),
          s("text", { class: "topo-sub", x: p.x + 12, y: p.y + 44 }, `${devs.length} devices · ${ready} ready${drift ? ` · ${drift} drift` : ""}`));
        // the platforms inside: a count per platform, the top bar split between their colours
        const plats = new Map<string, { pl: Platform; n: number }>();
        for (const d of devs) { const pl = platformOf(d); const e = plats.get(pl.label) ?? plats.set(pl.label, { pl, n: 0 }).get(pl.label)!; e.n++; }
        const ps = [...plats.values()].sort((a, b) => b.n - a.n || a.pl.label.localeCompare(b.pl.label));
        let bx = p.x;
        for (const { pl, n } of ps) {
          const w = (p.w * n) / devs.length;
          node.append(platBar(pl.key, bx, p.y, w, p.x, p.w));
          bx += w;
        }
        node.append(s("text", { class: "topo-sub", x: p.x + 12, y: p.y + 60 },
          s("title", {}, ps.map(({ pl, n }) => `${n} × ${pl.label}`).join("\n")),
          clip(ps.map(({ pl, n }) => `${n} ${pl.os || pl.vendor || "?"}`).join(" · "), Math.floor((p.w - 24) / CH))));
        node.addEventListener("click", clicked(() => toggleGroup(gb.name)));
        layer.append(node);
      }
    }

    // where a port's link leaves: along its side, ordered like what it leads to
    type Slot = { port?: TopoPort; crowd?: Crowd; anchor?: boolean };
    const anchorEl = (x: number, y: number) => s("circle", { class: "topo-anchor", cx: x, cy: y, r: 4 },
      s("title", {}, "Sessions, tunnels and links without a known port meet the device here"));
    const slotAt = (d: TopoDevice, sl: Slot) => {
      const peer = sl.crowd ? sl.crowd.id : portPeer.get(d.id + "|" + sl.port!.name);
      const q = peer ? pos.get(peer) : undefined;
      return q ? (lr ? q.y + q.h / 2 : q.x + q.w / 2) : Infinity;
    };
    const order = (d: TopoDevice, list: Slot[]) => list.map((sl, i) => ({ sl, i, at: slotAt(d, sl) })).sort((a, b) => a.at - b.at || a.i - b.i).map((x) => x.sl);
    const bundleEl = (d: TopoDevice, c: Crowd, x: number, y: number, w: number) => {
      const mine = d.ports.filter((pt) => bundled.get(d.id + "|" + pt.name) === c);
      const b = s("g", { class: "topo-port topo-bundle" },
        s("title", {}, `${mine.length} ports to the ${c.members.length} ${c.mac ? "neighbors LLDP knows only by MAC" : "neighbors"} summed up in one box: ${mine.map((pt) => pt.name).join(", ")}`),
        s("rect", { x, y, width: w, height: PH, rx: 3 }),
        s("text", { class: "pname", x: x + w / 2, y: y + PH - 4, "text-anchor": "middle" }, `×${mine.length}`));
      b.addEventListener("click", clicked(() => { openCrowds.add(c.id); fitted = false; draw(); }));
      if (pick && mine.some((pt) => pickables.has("p:" + d.id + "|" + pt.name))) { b.classList.add("pickable"); b.setAttribute("data-pick", "c:" + c.id); }
      return { el: b, ports: mine };
    };

    // devices: cards with their logical interfaces line by line
    for (const d of g.devices) {
      if (hiddenIn.has(d.id)) continue;
      const p = pos.get(d.id)!;
      obstacles.push(p);
      const gEl = s("g", { class: "topo-dev" + (isSel("device", d.id) ? " sel" : "") + hlClass("nodes", d.id) + (isNew("dev:" + d.id) ? " chg" : "") + (d.ready === "True" ? "" : " notready") });
      gEl.addEventListener("click", clicked(() => select({ t: "device", id: d.id })));
      const title = s("title", {}, `${d.name}\n${[d.manufacturer, d.model].filter(Boolean).join(" ")} ${d.firmware ?? ""}\nReady: ${d.ready}${d.paused ? " (paused)" : ""}`);
      const tx = p.x + (lr ? 24 : 12);
      gEl.append(title,
        s("rect", { class: "topo-box" + (isBgw(d) ? " bgw" : ""), x: p.x, y: p.y, width: p.w, height: p.h, rx: 6 }),
        s("circle", { class: "topo-ready " + (d.ready === "True" ? "ok" : d.ready === "False" ? "err" : "unk"), cx: tx, cy: p.y + 18, r: 4 }),
        s("text", { class: "topo-name", x: tx + 10, y: p.y + 22 }, d.name + (d.paused ? " ⏸" : "")),
        s("text", { class: "topo-sub", x: tx, y: p.y + 38 }, subText(d)),
        provLine(d, tx, p.y + 38 + LINE_H));
      platTag(gEl, platformOf(d), p);
      const kw = keyW(d);
      linesOf.get(d.id)!.forEach((l, i) => {
        const yy = p.y + 56 + LINE_H + i * LINE_H;
        gEl.append(s("text", { class: "topo-sub" + (lay === "physical" ? "" : " layer-sub"), x: tx, y: yy }, l.k));
        if (l.v) gEl.append(s("text", { class: "topo-addr", x: tx + (kw + 2) * CH, y: yy }, l.v));
      });
      // comparison with the device: a summary in the card's corner
      const cmp = deviceCmp(d);
      const cx = p.x + p.w - (lr ? 20 : 8);
      if (comparing.has(d.id)) gEl.append(s("text", { class: "topo-cmp busy", x: cx, y: p.y + 18, "text-anchor": "end" }, "comparing…"));
      else if (cmp) gEl.append(s("text", { class: "topo-cmp" + (cmp.fail ? " fail" : " pass"), x: cx, y: p.y + 18, "text-anchor": "end" },
        s("title", {}, `Compared with the device: ${cmp.pass} in sync, ${cmp.fail} drift, ${cmp.other} other`), cmp.fail ? `✗ ${cmp.fail} drift` : `✓ ${cmp.pass}`));
      // ports: towards lower tiers on the top (left), the others on the bottom (right)
      const lo: Slot[] = [], hi: Slot[] = [];
      for (const pt of portsOf(d)) (towardLower(d, pt.name) ? lo : hi).push({ port: pt });
      for (const c of bundlesOf(d)) hi.push({ crowd: c });
      for (const [sorted, low] of [[order(d, lo), true], [order(d, hi), false]] as const) {
        // the point for lines without a port: in the middle of the side
        const list: Slot[] = anchors(d, low ? -1 : 1) ? [...sorted.slice(0, sorted.length >> 1), { anchor: true }, ...sorted.slice(sorted.length >> 1)] : sorted;
        const sd = low ? -1 : 1;
        if (!lr) {
          const edge = low ? "top" : "bottom";
          const span = list.reduce((w, sl) => w + (sl.crowd ? 2 * pw : pw), 0);
          let px = p.x + (p.w - span) / 2 + (pw - PORT_W) / 2;
          const py = low ? p.y - PH / 2 : p.y + p.h - PH / 2;
          const at = (x: number): PortAt => ({ x, y: low ? py : py + PH, dx: 0, dy: low ? -1 : 1 });
          for (const sl of list) {
            if (sl.anchor) {
              const ay = low ? p.y : p.y + p.h;
              gEl.append(anchorEl(px + PORT_W / 2, ay));
              anchorPt.set(d.id + "|" + sd, { x: px + PORT_W / 2, y: ay + sd * 4, dx: 0, dy: sd });
              px += pw;
            } else if (sl.port) {
              portPos.set(d.id + "|" + sl.port.name, at(px + PORT_W / 2));
              gEl.append(portEl(d, sl.port, px, py, edge));
              px += pw;
            } else {
              const bw = pw + PORT_W, b = bundleEl(d, sl.crowd!, px, py, bw);
              gEl.append(b.el);
              for (const pt of b.ports) portPos.set(d.id + "|" + pt.name, at(px + bw / 2));
              px += 2 * pw;
            }
          }
        } else {
          const edge = low ? "left" : "right";
          let py = p.y + (p.h - list.length * PSTEP) / 2 + (PSTEP - PH) / 2;
          const px = (low ? p.x : p.x + p.w) - PORT_W / 2;
          const at = (y: number): PortAt => ({ x: low ? px : px + PORT_W, y, dx: low ? -1 : 1, dy: 0 });
          for (const sl of list) {
            if (sl.anchor) {
              const ax = low ? p.x : p.x + p.w;
              gEl.append(anchorEl(ax, py + PH / 2));
              anchorPt.set(d.id + "|" + sd, { x: ax + sd * 4, y: py + PH / 2, dx: sd, dy: 0 });
            } else if (sl.port) {
              portPos.set(d.id + "|" + sl.port.name, at(py + PH / 2));
              gEl.append(portEl(d, sl.port, px, py, edge));
            } else {
              const b = bundleEl(d, sl.crowd!, px, py, PORT_W);
              gEl.append(b.el);
              for (const pt of b.ports) portPos.set(d.id + "|" + pt.name, at(py + PH / 2));
            }
            py += PSTEP;
          }
        }
      }
      // picking: the switch itself can be picked, and the card stays bright
      // around its pickable ports
      markPick(gEl, "d:" + d.id, p.x, p.y);
      if (pick && gEl.querySelector(".pickable, .picked")) gEl.classList.add("pick-in");
      layer.append(gEl);
    }

    // where a neighbor's links meet it: on the side facing what it links to
    const centreX = (ids: string[]) => { const ps = ids.map((id) => pos.get(id)).filter((q): q is Placed => !!q); return ps.length ? ps.reduce((s, q) => s + q.x + q.w / 2, 0) / ps.length : 0; };
    const centreY = (ids: string[]) => { const ps = ids.map((id) => pos.get(id)).filter((q): q is Placed => !!q); return ps.length ? ps.reduce((s, q) => s + q.y + q.h / 2, 0) / ps.length : 0; };
    // (what is in its own column, row: down, right, like a switch's ports to
    // its own tier)
    const facing = (p: Placed, ids: string[]) => ((lr ? centreX(ids) < p.x : centreY(ids) < p.y) ? -1 : 1);
    const pinsAt = (p: Placed, side: number, i: number, n: number): PortAt => lr
      ? { x: side < 0 ? p.x : p.x + p.w, y: p.y + ((i + 0.5) * p.h) / n, dx: side, dy: 0 }
      : { x: p.x + 12 + ((i + 0.5) * (p.w - 24)) / n, y: side < 0 ? p.y : p.y + p.h, dx: 0, dy: side };

    // neighbors that aren't Devices
    for (const e of g.externals) {
      if (hiddenIn.has(e.id) || offLayer(e)) continue;
      const p = pos.get(e.id);
      if (!p) continue;
      obstacles.push(p);
      const gEl = s("g", { class: "topo-dev ext" + (isSel("ext", e.id) ? " sel" : "") + hlClass("nodes", e.id) });
      gEl.addEventListener("click", clicked(() => select({ t: "ext", id: e.id })));
      gEl.append(s("title", {}, `${e.name}: not a Device in this cluster${e.chassisId ? "\nchassis " + e.chassisId : ""}`),
        s("rect", { class: "topo-box ext", x: p.x, y: p.y, width: p.w, height: p.h, rx: lr ? 12 : 18 }),
        s("text", { class: "topo-name", x: p.x + 14, y: p.y + (lr ? 19 : 26) }, clip(e.name, lr ? 22 : 20)),
        s("text", { class: "topo-sub", x: p.x + 14, y: p.y + (lr ? 34 : 44) }, "not managed"));
      markPick(gEl, "h:" + e.id, p.x, p.y);
      const side = facing(p, peersOf(e.id));
      e.ports.forEach((pt, i) => portPos.set(e.id + "|" + pt, pinsAt(p, side, Math.min(i, 3), Math.min(e.ports.length, 4))));
      layer.append(gEl);
    }

    // crowds: one box for many neighbors; their links meet along its near side
    for (const c of crowds) {
      if (!c.members.some((e) => hiddenIn.get(e.id) === c.id)) continue; // in a collapsed group
      const p = pos.get(c.id)!;
      obstacles.push(p);
      const on = c.key.split(",").map((id) => devById.get(id)?.name ?? id).join(", ");
      const what = c.mac ? "neighbors LLDP knows only by MAC address" : "neighbors";
      const gEl = s("g", { class: "topo-dev ext crowd" + (c.members.some((e) => hl?.nodes.has(e.id)) ? " hl" : "") });
      gEl.append(s("title", {}, `${c.members.length} ${what} on ${on}:\n${c.members.slice(0, 40).map((e) => e.name).join(", ")}${c.members.length > 40 ? ", …" : ""}\nClick to show each one`),
        s("rect", { class: "topo-box ext", x: p.x, y: p.y, width: p.w, height: p.h, rx: lr ? 12 : 18 }),
        s("text", { class: "topo-name", x: p.x + 14, y: p.y + (lr ? 19 : 26) }, `▸ ${c.members.length} ${c.mac ? "MAC only" : "neighbors"}`),
        s("text", { class: "topo-sub", x: p.x + 14, y: p.y + (lr ? 34 : 44) }, "click to show them"));
      gEl.addEventListener("click", clicked(() => { openCrowds.add(c.id); fitted = false; draw(); }));
      // picking: a crowd with hosts to pick pulses; a click shows them
      if (pick && c.members.some((m) => pickables.has("h:" + m.id))) { gEl.classList.add("pickable"); gEl.setAttribute("data-pick", "c:" + c.id); }
      layer.append(gEl);
      const n = c.members.length;
      c.members.forEach((e, i) => { for (const pt of e.ports) portPos.set(e.id + "|" + pt, pinsAt(p, -1, i, n)); });
    }
    for (const r of openRuns) {
      const t = s("text", { class: "topo-group-label toggle", x: r.x, y: r.y }, s("title", {}, "Sum these up in one box again"), `▾ ${r.n} ${r.id.endsWith(":mac") ? "MAC only" : "neighbors"}: show as one box`);
      t.addEventListener("click", clicked(() => { openCrowds.delete(r.id); fitted = false; draw(); }));
      layer.append(t);
    }

    // a node's point for lines without a port: a device's marked one, else
    // the middle of its box's side (a neighbor, a collapsed group)
    anchorFor = (me, other) => {
      const side = sideTo(me, other);
      const at = anchorPt.get(me + "|" + side);
      if (at) return at;
      const p = pos.get(me);
      if (!p) return null;
      return lr ? { x: side < 0 ? p.x : p.x + p.w, y: p.y + p.h / 2, dx: side, dy: 0 } : { x: p.x + p.w / 2, y: side < 0 ? p.y : p.y + p.h, dx: 0, dy: side };
    };

    // links, under the devices; faint under the routing and overlay layers
    const linkLayer = s("g", { class: "topo-links" + (lay === "physical" ? "" : " faint") });
    const linkPath = new Map<string, string>();
    // links into a summed-up crowd: one line per switch, in its most common state
    const bundleLinks = new Map<string, TopoLink[]>();
    for (const l of g.links) {
      const c = crowdOfMember.get(l.a.node) ?? crowdOfMember.get(l.b.node);
      const dev = crowdOfMember.has(l.a.node) ? l.b.node : l.a.node;
      if (c && hiddenIn.get(c.members[0].id) === c.id) (bundleLinks.get(dev + "|" + c.id) ?? bundleLinks.set(dev + "|" + c.id, []).get(dev + "|" + c.id)!).push(l);
    }
    for (const [k, ls] of bundleLinks) {
      const [dev, cid] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
      const first = ls[0];
      const devEnd = crowdOfMember.has(first.a.node) ? first.b : first.a;
      const a = endPoint(devEnd, cid, pos, portPos), cp = pos.get(cid);
      if (!a || !cp) continue;
      const d = route(a, pinsAt(cp, -1, 0, 1));
      const count = new Map<string, number>();
      for (const l of ls) count.set(l.state, (count.get(l.state) ?? 0) + 1);
      const main = [...count].sort((x, y) => y[1] - x[1])[0][0];
      const gEl = s("g", { class: "topo-link bundle lk-" + main });
      gEl.append(s("title", {}, `${ls.length} links from ${nodeName(dev)}: ${[...count].map(([st, n]) => `${n} ${st}`).join(", ")}\nClick the box to show each one`),
        s("path", { class: "hit", d }), s("path", { class: "line", d }));
      linkLayer.append(gEl);
    }
    for (const l of g.links) {
      if (inside(l.a.node, l.b.node)) continue;
      if (bundled.has(l.a.node + "|" + l.a.port) && hiddenIn.has(l.b.node) || bundled.has(l.b.node + "|" + l.b.port) && hiddenIn.has(l.a.node)) continue;
      const a = endPoint(l.a, l.b.node, pos, portPos), b = endPoint(l.b, l.a.node, pos, portPos);
      if (!a || !b) continue;
      const d = route(a, b);
      linkPath.set(l.id, d);
      const gEl = s("g", { class: "topo-link lk-" + l.state + (isSel("link", l.id) ? " sel" : "") + hlClass("links", l.id) + (isNew("link:" + l.id) ? " chg" : "") });
      gEl.addEventListener("click", clicked(() => select({ t: "link", id: l.id })));
      gEl.append(s("title", {}, `${epText(l.a)} — ${epText(l.b)}\n${LINK_TEXT[l.state] ?? l.state}${l.detail ? "\n" + l.detail : ""}`),
        s("path", { class: "hit", d }), s("path", { class: "line", d }));
      linkLayer.append(gEl);
    }
    // the layer on top of the links, still under the devices
    const over = s("g", { class: "topo-over" });
    if (lay === "underlay") drawUnderlay(g, pos, linkPath, over);
    if (lay === "overlay") drawOverlay(g, pos, over);
    if (trace) drawTrace(g, linkPath, over);
    layer.prepend(linkLayer, over);
    if (!fitted) fit();
  }

  // A line between two ends: it leaves each straight out of its side.
  // Facing each other, it runs the short way, through the gaps of any column
  // (row) of boxes in between. Out of the same side (two cards in one column),
  // it loops just past everything between them. Otherwise an S.
  function route(a: PortAt, b: PortAt): string {
    const lr = lrNow;
    const M = (p: { x: number; y: number }) => (lr ? p.x : p.y), C = (p: { x: number; y: number }) => (lr ? p.y : p.x);
    const pt = (m: number, c: number) => (lr ? `${m},${c}` : `${c},${m}`);
    const span = (p: Placed): [number, number] => (lr ? [p.x, p.x + p.w] : [p.y, p.y + p.h]);
    const across = (p: Placed): [number, number] => (lr ? [p.y, p.y + p.h] : [p.x, p.x + p.w]);
    const da = lr ? a.dx : a.dy, db = lr ? b.dx : b.dy;
    const near = (p: Placed, q: PortAt) => q.x >= p.x - PORT_W && q.x <= p.x + p.w + PORT_W && q.y >= p.y - PORT_W && q.y <= p.y + p.h + PORT_W;
    const others = obstacles.filter((p) => !near(p, a) && !near(p, b));
    const dir = Math.sign(M(b) - M(a));
    if (dir && da === dir && db === -dir) {
      const [cl0, ch0] = [Math.min(C(a), C(b)), Math.max(C(a), C(b))];
      // wider cards in an end's own column, level with the way to the other
      // end: the line runs straight past them, out of (into) the column
      const reach = (q: PortAt, out: number) => {
        let edge = M(q);
        for (const p of others) {
          const [s, e] = span(p), [cs, ce] = across(p);
          if (s < M(q) && e > M(q) && ce > cl0 && cs < ch0) edge = out > 0 ? Math.max(edge, e + 8) : Math.min(edge, s - 8);
        }
        return edge;
      };
      let ea = reach(a, dir), eb = reach(b, -dir);
      if ((eb - ea) * dir < 20) [ea, eb] = [M(a), M(b)];
      const [lo, hi] = [Math.min(ea, eb), Math.max(ea, eb)];
      // the boxes in between, in bands (columns left to right, rows top down)
      const inside = others.filter((p) => { const [s, e] = span(p); return s > lo && e < hi; }).sort((p, q) => span(p)[0] - span(q)[0]);
      const bands: { s: number; e: number; boxes: Placed[] }[] = [];
      for (const p of inside) {
        const [s, e] = span(p), last = bands[bands.length - 1];
        if (last && s < last.e) { last.e = Math.max(last.e, e); last.boxes.push(p); } else bands.push({ s, e, boxes: [p] });
      }
      if (dir < 0) bands.reverse();
      // the points it passes; "line": straight from the one before
      const pts: { m: number; c: number; line?: boolean }[] = [{ m: M(a), c: C(a) }];
      if (ea !== M(a)) pts.push({ m: ea, c: C(a), line: true });
      for (const bd of bands) {
        const cur = pts[pts.length - 1];
        // where the curve from here on is at m: it leaves and arrives level,
        // so it turns mostly in the middle
        const at = (m: number) => { const u = Math.min(1, Math.max(0, (m - cur.m) / (eb - cur.m))); return cur.c + (C(b) - cur.c) * u * u * (3 - 2 * u); };
        const [m1, m2] = dir > 0 ? [bd.s, bd.e] : [bd.e, bd.s];
        const c1 = at(m1), c2 = at(m2), cl = Math.min(c1, c2), ch = Math.max(c1, c2);
        const blocked = bd.boxes.map(across).map(([s, e]) => [s - 6, e + 6] as [number, number]).sort((x, y) => x[0] - y[0]);
        if (!blocked.some(([s, e]) => e > cl && s < ch)) continue;
        // through the gap nearest the curve, kept in order with the others
        const gaps: [number, number][] = [];
        let from = -Infinity;
        for (const [s, e] of blocked) { if (s > from) gaps.push([from, s]); from = Math.max(from, e); }
        gaps.push([from, Infinity]);
        const want = at((m1 + m2) / 2);
        const c = gaps.map(([s, e]) => Math.min(Math.max(want, s), e)).sort((x, y) => Math.abs(x - want) - Math.abs(y - want))[0];
        pts.push({ m: m1 - dir * 8, c }, { m: m2 + dir * 8, c, line: true });
      }
      if (eb !== M(b)) pts.push({ m: eb, c: C(b) });
      pts.push({ m: M(b), c: C(b), line: eb !== M(b) });
      let d = `M${pt(pts[0].m, pts[0].c)}`;
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1], q = pts[i];
        if (q.line) { d += ` L${pt(q.m, q.c)}`; continue; }
        const k = Math.max(i === 1 || i === pts.length - 1 ? 30 : 10, Math.abs(q.m - p.m) / 2);
        d += ` C${pt(p.m + dir * k, p.c)} ${pt(q.m - dir * k, q.c)} ${pt(q.m, q.c)}`;
      }
      return d;
    }
    if (da && da === db) {
      // a loop out of the shared side, past every box between the two
      const [cl, ch] = [Math.min(C(a), C(b)), Math.max(C(a), C(b))];
      let edge = da > 0 ? Math.max(M(a), M(b)) : Math.min(M(a), M(b));
      // what sticks out past the edge between them (a wider card in the
      // column), not a column further out
      const between = others.filter((p) => { const [cs, ce] = across(p); return ce > cl && cs < ch; });
      for (let moved = true; moved; ) {
        moved = false;
        for (const p of between) {
          const [s, e] = span(p);
          if (da > 0 && s < edge && e + 4 > edge) { edge = e + 4; moved = true; }
          if (da < 0 && e > edge && s - 4 < edge) { edge = s - 4; moved = true; }
        }
      }
      // the curve reaches 3/4 of the way to its control points
      const k = 20 + Math.min(40, (ch - cl) * 0.05);
      const from = da > 0 ? Math.max(M(a), M(b)) : Math.min(M(a), M(b));
      const m = from + (edge + da * k - from) / 0.75;
      return `M${a.x},${a.y} C${pt(m, C(a))} ${pt(m, C(b))} ${b.x},${b.y}`;
    }
    const k = Math.max(40, Math.abs(M(b) - M(a)) / 2);
    return `M${a.x},${a.y} C${a.x + a.dx * k},${a.y + a.dy * k} ${b.x + b.dx * k},${b.y + b.dy * k} ${b.x},${b.y}`;
  }

  // the lines inside a device card: in the physical layer its logical
  // interfaces, one per line (name, address); in the other layers what the
  // layer is about
  function cardLines(d: TopoDevice, linked: Set<string>): { k: string; v: string }[] {
    if (layer_() !== "physical") { const t = subLine(d, linked); return t ? [{ k: t, v: "" }] : []; }
    const ls = d.logical.map((l) => ({ k: l.name, v: [...(l.iface?.ipv4 ?? []), ...(l.iface?.ipv6 ?? [])][0] ?? "" }));
    const hidden = hiddenPorts(d, linked);
    return hidden ? [...ls, { k: hidden, v: "" }] : ls;
  }

  // the third line of a device box: what the layer is about
  function subLine(d: TopoDevice, linked: Set<string>) {
    switch (layer_()) {
      case "underlay": {
        const r = d.routing;
        if (!r) return "no routing objects";
        return [r.ospf?.length ? "OSPF" : "", r.isis?.length ? "IS-IS" : "", r.pim ? "PIM" : "", r.rp?.length ? "RP" : "", r.routerId ? "id " + r.routerId : ""].filter(Boolean).join(" · ");
      }
      case "overlay": {
        const o = d.overlay, r = d.routing;
        const vnis = graph?.segments.filter((sg) => sg.members.some((m) => m.device === d.id)).map((sg) => sg.vni) ?? [];
        const evpn = graph?.sessions.some((x) => overlaySess(x) && (x.a.node === d.id || x.b.node === d.id));
        return [r?.asn && evpn ? "AS " + r.asn : "", r?.rr && evpn ? "RR" : "", o?.vtep ? "VTEP " + o.vtep : "", o?.bgw ? `BGW site ${o.bgw.multisiteId ?? "?"}` : "",
          vnis.length ? "VNI " + vnis.join(",") : ""].filter(Boolean).join(" · ") || "not in the overlay";
      }
      default:
        return d.logical.map((l) => l.name + (l.iface?.ipv4?.[0] ? " " + l.iface.ipv4[0] : "")).join("  ") || hiddenPorts(d, linked);
    }
  }

  // lines between nodes without ports (sessions, tunnels): from each node's
  // point on the side facing the other, the short way around the boxes
  function arcs<T extends { id: string; a: string; b: string }>(items: T[]) {
    const out = new Map<string, string>();
    for (const it of items) {
      const a = anchorFor(it.a, it.b), b = anchorFor(it.b, it.a);
      if (a && b) out.set(it.id, route(a, b));
    }
    return out;
  }

  function drawUnderlay(g: TopoGraph, pos: Map<string, Placed>, linkPath: Map<string, string>, into: SVGGElement) {
    // IGP adjacencies run over their link
    for (const x of g.sessions.filter((y) => y.proto !== "bgp")) {
      const d = x.link ? linkPath.get(x.link) : undefined;
      if (!d) continue;
      into.append(sessEl(x, d));
    }
    drawBGP(g.sessions.filter((y) => y.proto === "bgp" && !overlaySess(y)), pos, into);
  }

  // both ends hidden in the same collapsed group: nothing to draw between them
  const inside = (a: string, b: string) => { const x = hiddenIn.get(a); return !!x && x === hiddenIn.get(b); };

  function drawBGP(bgp: TopoSession[], pos: Map<string, Placed>, into: SVGGElement) {
    bgp = bgp.filter((x) => !inside(x.a.node, x.b.node));
    const paths = arcs(bgp.map((x) => ({ id: x.id, a: x.a.node, b: x.b.node })));
    for (const x of bgp) { const d = paths.get(x.id); if (d) into.append(sessEl(x, d)); }
  }

  function sessEl(x: TopoSession, d: string) {
    const gEl = s("g", { class: `topo-sess ${x.proto} st-${x.state}` + (isSel("sess", x.id) ? " sel" : "") + hlClass("sess", x.id) + (isNew("sess:" + x.id) ? " chg" : "") });
    gEl.addEventListener("click", clicked(() => select({ t: "sess", id: x.id })));
    gEl.append(s("title", {}, `${protoLabel(x.proto)} ${sessEnd(x.a)} — ${sessEnd(x.b)}\n${SESS_TEXT[x.state] ?? x.state}${x.info?.length ? "\n" + x.info.join(", ") : ""}${x.detail ? "\n" + x.detail : ""}`),
      s("path", { class: "hit", d }), s("path", { class: "line", d }));
    return gEl;
  }

  function drawOverlay(g: TopoGraph, pos: Map<string, Placed>, into: SVGGElement) {
    // the control plane: EVPN sessions, under the tunnels
    drawBGP(g.sessions.filter(overlaySess), pos, into);
    const ts = tunnels(g).filter((t) => !inside(t.a, t.b));
    const paths = arcs(ts);
    for (const t of ts) {
      const d = paths.get(t.id);
      if (!d) continue;
      const gEl = s("g", { class: `topo-sess tun ${t.kind} st-${t.state}` + (isSel("tun", t.id) ? " sel" : "") + hlClass("sess", t.id) });
      gEl.addEventListener("click", clicked(() => select({ t: "tun", id: t.id })));
      gEl.append(s("title", {}, `${t.kind === "multisite" ? "Multi-site VXLAN (border gateways)" : "VXLAN"} ${nodeName(t.a)} — ${nodeName(t.b)}\nVNI ${t.vnis.join(", ")}\n${TUN_TEXT[t.state]}`),
        s("path", { class: "hit", d }), s("path", { class: "line", d }));
      into.append(gEl);
    }
  }
  let carrying = new Set<string>();

  function hiddenPorts(d: TopoDevice, linked: Set<string>) {
    const n = d.ports.filter((p) => !shown(p, linked, d)).length;
    return n ? `+${n} unused ports` : "";
  }

  function portEl(d: TopoDevice, p: TopoPort, x: number, y: number, edge: "top" | "bottom" | "left" | "right") {
    const f = p.iface;
    const st = !f ? "free" : f.adminState === "Down" ? "admin" : f.operational === "True" ? "up" : f.operational === "False" ? "down" : "warn";
    const key = `port:${d.id}|${p.name}`;
    const pc = f ? cmpOf(f.id) : undefined;
    const gEl = s("g", { class: "topo-port pt-" + st + (carrying.has(d.id + "|" + p.name) ? " carry" : "") + (pc?.verdict === "fail" ? " drift" : "") + (isSel("port", d.id + "|" + p.name) ? " sel" : "") + hlClass("ports", d.id + "|" + p.name) + (isNew(key) ? " chg" : "") });
    gEl.addEventListener("click", clicked(() => select({ t: "port", dev: d.id, port: p.name })));
    const short = p.name.replace(/^(ethernet-?|eth|Ethernet)/i, "");
    // the port's name inside it; its address outside, away from the box
    const ip = ipChk.checked ? [...(f?.ipv4 ?? []), ...(f?.ipv6 ?? [])][0] : undefined;
    gEl.append(s("title", {}, portTitle(p)),
      s("rect", { x, y, width: PORT_W, height: PH, rx: 3 }),
      s("text", { class: "pname", x: x + PORT_W / 2, y: y + PH - 4.5, "text-anchor": "middle" }, clip(short, 6)));
    if (ip) {
      const at = edge === "top" ? { x: x + PORT_W / 2, y: y - 5, a: "middle" } : edge === "bottom" ? { x: x + PORT_W / 2, y: y + PH + 11, a: "middle" }
        // on the sides: just above the line leaving the port, so it doesn't run through the address
        : edge === "left" ? { x: x - 4, y: y + PH / 2 - 3, a: "end" } : { x: x + PORT_W + 4, y: y + PH / 2 - 3, a: "start" };
      gEl.append(s("text", { class: "topo-ip", x: at.x, y: at.y, "text-anchor": at.a }, ip));
    }
    markPick(gEl, "p:" + d.id + "|" + p.name, x, y);
    return gEl;
  }

  function portTitle(p: TopoPort) {
    const f = p.iface;
    if (!f) return `${p.name}\nno Interface configures this port${p.type ? "\n" + p.type : ""}`;
    return [`${p.name} (${f.name})`, f.description, `admin ${f.adminState || "?"}, oper ${f.operational === "True" ? "up" : f.operational === "False" ? "down" : "unknown"}`,
      ...(f.ipv4 ?? []), f.ready !== "True" && f.reason ? `not ready: ${f.reason}` : ""].filter(Boolean).join("\n");
  }

  function endPoint(e: { node: string; port: string }, other: string, pos: Map<string, Placed>, portPos: Map<string, PortAt>): PortAt | null {
    const pp = portPos.get(e.node + "|" + e.port);
    const box = pos.get(e.node);
    if (!box) return null;
    if (pp) return pp;
    // no port drawn for it (unknown, or the node is in a collapsed group):
    // the node's point on the side facing the other end
    return anchorFor(e.node, other);
  }

  function fit() {
    if (!graph || canvas.hidden) return;
    const bb = layer.getBBox();
    const r = svg.getBoundingClientRect();
    if (!bb.width || !r.width) return;
    const kw = (r.width - 40) / bb.width, kh = (r.height - 40) / bb.height;
    // left to right: as wide as the view, from the top (a tall drawing is
    // dragged up and down); top down: all of it
    const k = Math.min(1.2, Math.max(0.15, lrNow ? kw : Math.min(kw, kh)));
    const tall = bb.height * k > r.height - 40;
    view = { k, x: (r.width - bb.width * k) / 2 - bb.x * k, y: tall ? 20 - bb.y * k : (r.height - bb.height * k) / 2 - bb.y * k };
    applyView();
    fitted = true;
  }

  // ----- lookups -----
  const devById = (id: string) => graph?.devices.find((d) => d.id === id);
  const resById = (id: string) => graph?.resources.find((r) => r.id === id);
  const portOf = (dev: string, port: string) => { const d = devById(dev); return d ? [...d.ports, ...d.logical].find((p) => p.name === port) : undefined; };
  const ifaceOf = (e: { node: string; port: string }): TopoIface | undefined => portOf(e.node, e.port)?.iface;
  const nodeName = (id: string) => id.startsWith("ext:") ? id.slice(4) : id.split("/")[1] ?? id;
  const epText = (e: { node: string; port: string }) => `${nodeName(e.node)} ${e.port}`;
  const linksOf = (node: string, port?: string) => graph?.links.filter((l) => (l.a.node === node && (!port || l.a.port === port)) || (l.b.node === node && (!port || l.b.port === port))) ?? [];
  const sessEnd = (e: TopoSession["a"]) => `${nodeName(e.node)}${e.port ? " " + e.port : ""}${e.address ? " " + e.address : ""}`;
  function isSel(t: string, id: string) {
    if (sel.t !== t) return false;
    if (sel.t === "device" || sel.t === "link" || sel.t === "ext" || sel.t === "sess" || sel.t === "seg" || sel.t === "tun") return sel.id === id;
    if (sel.t === "port") return sel.dev + "|" + sel.port === id;
    return false;
  }

  // select shows x in the side panel and highlights it in the drawing; from the
  // side panel (focus), the drawing also moves to it when it's out of view
  function select(x: Sel, focus = false, fromList = false) {
    sel = x;
    draw();
    renderSide();
    if (focus) focusHL();
    // the cluster list selects the same Device, so Resources and the header follow
    const id = x.t === "device" ? x.id : x.t === "port" ? x.dev : "";
    const d = id ? graph?.devices.find((y) => y.id === id) : undefined;
    if (d && !fromList) ctx.deviceSelected?.(d.namespace, d.name);
  }

  // ----- highlight: what the selection is, or configures, in the drawing -----
  interface HL { nodes: Set<string>; ports: Set<string>; links: Set<string>; sess: Set<string> }
  let hl: HL | null = null;

  function computeHL(): HL | null {
    if (!graph || sel.t === "cluster") return null;
    const g = graph;
    const out: HL = { nodes: new Set(), ports: new Set(), links: new Set(), sess: new Set() };
    // routing and overlay selections light up their own elements only
    switch (sel.t) {
      case "sess": {
        const x = g.sessions.find((y) => y.id === (sel as { id: string }).id);
        if (!x) return out;
        out.sess.add(x.id); out.nodes.add(x.a.node); out.nodes.add(x.b.node);
        if (x.link) out.links.add(x.link);
        if (x.a.port) out.ports.add(x.a.node + "|" + x.a.port);
        if (x.b.port) out.ports.add(x.b.node + "|" + x.b.port);
        return out;
      }
      case "seg": {
        const sg = g.segments.find((y) => y.id === (sel as { id: string }).id);
        if (!sg) return out;
        for (const m of sg.members) { out.nodes.add(m.device); for (const p of m.ports ?? []) out.ports.add(m.device + "|" + p); }
        for (const t of tunnels(g, [sg])) out.sess.add(t.id);
        return out;
      }
      case "trace": {
        if (!trace) return out;
        for (const hop of trace.paths.flat()) {
          out.nodes.add(hop.node);
          if (hop.link) out.links.add(hop.link);
          if (hop.in) out.ports.add(hop.node + "|" + hop.in);
          if (hop.out) out.ports.add(hop.node + "|" + hop.out);
        }
        for (const l of traceEnds()) out.links.add(l.id);
        return out;
      }
      case "tun": {
        const [a, b] = (sel as { id: string }).id.split("--");
        out.sess.add((sel as { id: string }).id); out.nodes.add(a); out.nodes.add(b);
        return out;
      }
      case "device":
        out.nodes.add(sel.id);
        for (const x of g.sessions) if (x.a.node === sel.id || x.b.node === sel.id) out.sess.add(x.id);
        for (const t of tunnels(g)) if (t.a === sel.id || t.b === sel.id) out.sess.add(t.id);
        break;
    }
    const ifacePort = new Map<string, string>(); // Interface resource ID -> "device|port"
    for (const d of g.devices) for (const p of [...d.ports, ...d.logical]) if (p.iface) ifacePort.set(p.iface.id, d.id + "|" + p.name);
    const addPort = (key: string) => { out.ports.add(key); out.nodes.add(key.slice(0, key.lastIndexOf("|"))); };
    // an object lights up its Device, the port it is (an Interface) and the
    // ports it refers to (LLDP interfaceRefs, a BGP peer's source interface, …)
    const addRes = (r: TopoResource) => {
      if (r.device) out.nodes.add(r.device);
      const own = ifacePort.get(r.id);
      if (own) addPort(own);
      for (const x of r.refs ?? []) { const k = x.target ? ifacePort.get(x.target) : undefined; if (k) addPort(k); }
    };
    const touches = (l: TopoLink, key: string) => l.a.node + "|" + l.a.port === key || l.b.node + "|" + l.b.port === key;
    switch (sel.t) {
      case "device":
      case "ext":
        out.nodes.add(sel.id);
        for (const l of g.links) if (l.a.node === sel.id || l.b.node === sel.id) out.links.add(l.id);
        return out;
      case "link": {
        const l = g.links.find((x) => x.id === (sel as { id: string }).id);
        if (l) { out.links.add(l.id); addPort(l.a.node + "|" + l.a.port); addPort(l.b.node + "|" + l.b.port); }
        return out;
      }
      case "port": addPort(sel.dev + "|" + sel.port); break;
      case "res": { const r = resById(sel.id); if (r) addRes(r); break; }
      case "kind": for (const r of g.resources) if (r.kind === sel.kind) addRes(r); break;
    }
    // the links on highlighted ports, and the ports at their other ends
    for (const l of g.links) {
      const keys = [...out.ports];
      if (keys.some((k) => touches(l, k))) {
        out.links.add(l.id);
        out.ports.add(l.a.node + "|" + l.a.port);
        out.ports.add(l.b.node + "|" + l.b.port);
      }
    }
    return out;
  }
  const hlClass = (set: "nodes" | "ports" | "links" | "sess", key: string) => (hl?.[set].has(key) ? " hl" : "");

  // focusHL brings the highlighted elements into view: it moves the drawing to
  // them, zooms out when they don't fit and zooms in (up to 1:1) when they are
  // too small to read
  function focusHL() {
    const els = [...layer.querySelectorAll<SVGGraphicsElement>(".topo-dev.hl, .topo-link.hl, .topo-sess.hl")];
    if (!els.length) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const e of els) { const b = e.getBBox(); x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height); }
    const r = svg.getBoundingClientRect();
    const pad = 40;
    const fitK = Math.max(0.15, Math.min(1, (r.width - pad * 2) / Math.max(1, x1 - x0), (r.height - pad * 2) / Math.max(1, y1 - y0)));
    const inView = view.x + x0 * view.k >= 0 && view.y + y0 * view.k >= 0 && view.x + x1 * view.k <= r.width && view.y + y1 * view.k <= r.height;
    if (inView && view.k >= fitK * 0.6) return;
    // keep the zoom when it's fine and only pan; otherwise zoom to fit them
    const k = view.k > fitK || view.k < fitK * 0.6 ? fitK : view.k;
    view = { k, x: r.width / 2 - ((x0 + x1) / 2) * k, y: r.height / 2 - ((y0 + y1) / 2) * k };
    applyView();
  }

  // ----- side panel -----
  const kv = (rows: [string, Child][]) => h("div", { class: "topo-kv" }, ...rows.filter(([, v]) => v !== "" && v !== undefined && v !== null).flatMap(([k, v]) => [h("div", { class: "muted" }, k), h("div", {}, v)]));
  const tag = (text: string, cls = "") => h("span", { class: "tag " + cls }, text);
  const readyTag = (r: string, reason?: string) => tag(r === "True" ? "ready" : r === "False" ? (reason || "not ready") : "unknown", r === "True" ? "tag-ok" : "tag-warn");
  const goRes = (id: string) => h("button", { class: "link small", onclick: () => select({ t: "res", id }, true) }, id.replace(/\/[^/]+\//, " "));
  const goPort = (dev: string, port: string) => h("button", { class: "link small", onclick: () => select({ t: "port", dev, port }, true) }, `${nodeName(dev)} ${port}`);
  const goNode = (id: string) => h("button", { class: "link small", onclick: () => select(id.startsWith("ext:") ? { t: "ext", id } : { t: "device", id }, true) }, nodeName(id));
  const goLink = (l: TopoLink) => h("button", { class: "link small", onclick: () => select({ t: "link", id: l.id }, true) }, `${epText(l.a)} — ${epText(l.b)}`);
  const linkTag = (l: TopoLink) => h("span", { class: "tag lk-tag lk-" + l.state }, l.state);
  const json = (v: unknown) => h("pre", { class: "code" }, stringify(v, 2));
  const section = (title: string, ...kids: Child[]) => h("div", { class: "topo-sec" }, h("h4", {}, title), ...kids);
  const conds = (cs?: { type: string; status: string; reason?: string; message?: string }[]) => cs?.length
    ? h("table", { class: "topo-table" }, ...cs.map((c) => h("tr", {}, h("td", {}, c.type), h("td", {}, tag(c.status, c.status === "True" ? "tag-ok" : c.type === "Paused" ? "" : "tag-warn")), h("td", { class: "muted" }, [c.reason, c.message].filter(Boolean).join(": ")))))
    : null;

  // renderSide redraws the details of the selection. A refresh of the same
  // selection keeps what the reader had: which sections (Spec, Status, …) were
  // open or closed, and how far the panel was scrolled.
  let sideKey = "";
  function renderSide() {
    const key = JSON.stringify(sel);
    const same = key === sideKey;
    sideKey = key;
    const opened = new Map<string, boolean>();
    if (same) for (const d of side.querySelectorAll("details")) opened.set(d.querySelector("summary")?.textContent ?? "", d.open);
    const scroll = aside.scrollTop;
    // every scrolling container around the panel keeps its position: in a
    // narrow window the drawing and the panel scroll together, and rebuilding
    // the panel would otherwise snap the page
    const outer: [HTMLElement, number][] = [];
    for (let p = aside.parentElement; p; p = p.parentElement) if (p.scrollTop) outer.push([p, p.scrollTop]);
    const keepOuter = () => { for (const [p, top] of outer) p.scrollTop = top; };
    clear(side);
    if (!graph) return;
    const g = graph;
    switch (sel.t) {
      case "cluster": append(side, ...overview(g)); break;
      case "device": { const d = devById(sel.id); if (d) append(side, ...deviceView(d)); else sel = { t: "cluster" }; break; }
      case "port": { const d = devById(sel.dev), p = portOf(sel.dev, sel.port); if (d && p) append(side, ...portView(d, p)); break; }
      case "link": { const l = g.links.find((x) => x.id === (sel as { id: string }).id); if (l) append(side, ...linkView(l)); break; }
      case "ext": { const e = g.externals.find((x) => x.id === (sel as { id: string }).id); if (e) append(side, ...extView(e)); break; }
      case "res": { const r = resById(sel.id); if (r) append(side, ...resView(r)); break; }
      case "kind": append(side, ...kindView(g, sel.kind)); break;
      case "sess": { const x = g.sessions.find((y) => y.id === (sel as { id: string }).id); if (x) append(side, ...sessView(x)); break; }
      case "seg": { const x = g.segments.find((y) => y.id === (sel as { id: string }).id); if (x) append(side, ...segView(x)); break; }
      case "tun": { const x = tunnels(g, g.segments).find((y) => y.id === (sel as { id: string }).id); if (x) append(side, ...tunView(x)); break; }
      case "trace": if (trace) append(side, ...traceView(trace)); break;
    }
    if (!side.childElementCount) append(side, ...overview(g));
    renderChanges();
    if (same) {
      for (const d of side.querySelectorAll("details")) {
        const o = opened.get(d.querySelector("summary")?.textContent ?? "");
        if (o !== undefined) d.open = o;
      }
      aside.scrollTop = scroll;
      keepOuter();
    } else aside.scrollTop = 0;
  }

  function overview(g: TopoGraph): Child[] {
    const states = new Map<string, number>();
    for (const l of g.links) states.set(l.state, (states.get(l.state) ?? 0) + 1);
    const byCat = new Map<string, typeof g.kinds>();
    for (const k of g.kinds) (byCat.get(k.category) ?? byCat.set(k.category, []).get(k.category)!).push(k);
    const unplaced = g.resources.filter((r) => !r.device);
    return [
      h("h3", {}, "Cluster ", h("span", { class: "muted small" }, context)),
      kv([["Devices", `${g.devices.length} (${g.devices.filter((d) => d.ready === "True").length} ready)`],
        ["Unmanaged neighbors", String(g.externals.length)],
        ["Links", h("span", {}, ...[...states].map(([st, n]) => h("span", { class: "tag lk-tag lk-" + st, title: LINK_TEXT[st] }, `${n} ${st}`)))],
        ["Resources", String(g.resources.length)]]),
      g.skipped?.length ? h("p", { class: "err small" }, "Not allowed to list: " + g.skipped.join(", ")) : null,
      ...underlaySummary(g), ...overlaySummary(g), compareOverview(g),
      section("Every kind the operator serves",
        h("p", { class: "muted small" }, "Grouped by what they configure. Click a kind to list its objects; kinds with none are greyed out."),
        ...CAT_ORDER.filter((c) => byCat.has(c)).map((c) => h("div", { class: "topo-cat" },
          h("div", { class: "muted small" }, CAT_LABEL[c]),
          h("div", {}, ...byCat.get(c)!.map((k) => h("button", { class: "chip-k" + (k.count ? "" : " none"), title: k.group, onclick: () => select({ t: "kind", kind: k.kind }, true) }, `${k.kind} ${k.count}`)))))),
      unplaced.length ? section("Not attached to a Device", h("div", { class: "topo-list" }, ...unplaced.map((r) => h("div", {}, goRes(r.id), " ", readyTag(r.ready, r.reason))))) : null,
    ];
  }

  function kindView(g: TopoGraph, kind: string): Child[] {
    const rs = g.resources.filter((r) => r.kind === kind);
    const k = g.kinds.find((x) => x.kind === kind);
    return [h("h3", {}, kind, " ", h("span", { class: "muted small" }, k ? `${k.group} · ${CAT_LABEL[k.category] ?? k.category}` : "")),
      rs.length ? h("div", { class: "topo-list" }, ...rs.map((r) => h("div", {}, goRes(r.id), " ", r.device ? h("span", { class: "muted small" }, "on ", goNode(r.device)) : null, " ", readyTag(r.ready, r.reason))))
        : h("p", { class: "muted" }, "No objects of this kind.")];
  }

  function deviceView(d: TopoDevice): Child[] {
    const pl = platformOf(d);
    const used = d.ports.filter((p) => p.iface || linksOf(d.id, p.name).length);
    const byCat = new Map<string, TopoResource[]>();
    for (const id of d.resources) { const r = resById(id); if (r) (byCat.get(r.category) ?? byCat.set(r.category, []).get(r.category)!).push(r); }
    return [
      h("h3", {}, d.name, " ", readyTag(d.ready), d.paused ? tag("paused", "tag-warn") : null, isBgw(d) ? tag("BGW") : null),
      h("div", { class: "row topo-controls" }, h("button", { class: "small", title: "Select this Device in the cluster list and show its Resources tab (Verify against the device is there)", onclick: () => ctx.openDevice(d.namespace, d.name) }, "Open in Resources"),
        h("button", { class: "small", title: "Edit the Device's spec as YAML, dry run, then apply", onclick: () => editSpec(devRef(d), undefined, d.id) }, "Edit spec…"),
        h("button", { class: "small", title: d.paused ? "Let the operator reconcile the Device again" : "Stop the operator from reconciling the Device and everything on it", onclick: () => pause(devRef(d), !d.paused) }, d.paused ? "Resume…" : "Pause…")),
      kv([["Namespace", d.namespace], ["Hostname", d.hostname ?? ""],
        ["Vendor", pl.vendor ? h("span", { title: pl.guessed ? `From the ${VENDOR_LABEL} label: the device reported nothing yet` : "The manufacturer the device reports" }, pl.vendor + (pl.guessed ? " (label)" : "")) : ""],
        ["Platform", h("span", { class: `plat-pill plat-${pl.key}` + (pl.guessed ? " guessed" : ""), title: platTitle(pl) }, pl.label)],
        ["Model", d.model ?? ""], ["Firmware", d.firmware ?? ""],
        ["Serial", d.serial ?? ""],
        ["Provider", d.provider ? h("span", { title: d.provider }, shortProvider(d.provider)) : ""],
        ["Address", d.address ?? ""], ["Phase", d.phase ?? ""],
        ["Ports", d.portSummary ?? `${d.ports.length}`],
        ["Labels", Object.keys(d.labels ?? {}).length ? h("div", { class: "small mono" }, ...Object.entries(d.labels!).map(([k, v]) => h("div", {}, `${k}=${v}`))) : ""]]),
      section(`Ports in use (${used.length} of ${d.ports.length})`, portTable(d, used)),
      d.logical.length ? section("Logical interfaces", portTable(d, d.logical)) : null,
      d.routing ? section("Routing (underlay and EVPN)", kv([["AS", d.routing.asn ? String(d.routing.asn) : ""], ["Router ID", d.routing.routerId ?? ""],
        ["Route reflector", d.routing.rr ? "yes, for some peers" : ""], ["OSPF", (d.routing.ospf ?? []).join(", ")], ["IS-IS", (d.routing.isis ?? []).join(", ")],
        ["PIM", d.routing.pim ? `yes${d.routing.rpTargets?.length ? ", RP " + d.routing.rpTargets.join(", ") : ""}` : ""],
        ["Holds RP", (d.routing.rp ?? []).join(", ")]]),
        sessList(g_().sessions.filter((x) => x.a.node === d.id || x.b.node === d.id), d.id)) : null,
      d.overlay ? section("Overlay", kv([["VTEP", d.overlay.vtep ? `${d.overlay.vtep} (${d.overlay.source ?? "?"})` : ""],
        ["NVE", d.overlay.nve ? goRes(d.overlay.nve) : ""], ["Host reachability", d.overlay.hostReachability ?? ""], ["L2 multicast", d.overlay.l2Group ?? ""],
        ["Border gateway", d.overlay.bgw ? h("span", {}, goRes(d.overlay.bgw.res), ` site ${d.overlay.bgw.multisiteId ?? "?"}, DCI ${(d.overlay.bgw.interconnect ?? []).join(", ") || "none"}`) : ""]]),
        segList(g_().segments.filter((sg) => sg.members.some((m) => m.device === d.id)), d.id)) : null,
      section(`Configured by (${d.resources.length})`,
        ...CAT_ORDER.filter((c) => byCat.has(c)).map((c) => h("div", { class: "topo-cat" }, h("div", { class: "muted small" }, CAT_LABEL[c]),
          h("div", { class: "topo-list" }, ...byCat.get(c)!.map((r) => h("div", {}, goRes(r.id), " ", readyTag(r.ready, r.reason), r.paused ? tag("paused", "tag-warn") : null, " ", cmpTag(cmpOf(r.id)))))))),
      compareSection(d),
      section("Conditions", conds(d.conditions)),
    ];
  }

  function portTable(d: TopoDevice, ports: TopoPort[]) {
    return h("table", { class: "topo-table" },
      h("tr", {}, ...["Port", "Admin", "Oper", "Address", "Peer"].map((x) => h("th", {}, x))),
      ...ports.map((p) => {
        const f = p.iface;
        const peers = linksOf(d.id, p.name).map((l) => { const o = l.a.node === d.id && l.a.port === p.name ? l.b : l.a; return h("span", {}, epText(o), " ", linkTag(l)); });
        return h("tr", {},
          h("td", {}, goPort(d.id, p.name)),
          h("td", {}, f?.adminState ?? "—"),
          h("td", {}, f ? (f.operational === "True" ? "up" : f.operational === "False" ? "down" : f.reason || "?") : "—"),
          h("td", { class: "mono" }, [...(f?.ipv4 ?? []), ...(f?.ipv6 ?? [])].join(" ") || (f?.unnumbered ? `unnumbered (${f.unnumbered})` : "")),
          h("td", {}, ...peers));
      }));
  }

  function portView(d: TopoDevice, p: TopoPort): Child[] {
    const f = p.iface;
    const res = f ? resById(f.id) : undefined;
    const ls = linksOf(d.id, p.name);
    return [
      h("h3", {}, `${d.name} ${p.name}`, " ", f ? readyTag(f.ready, f.reason) : tag("unconfigured")),
      kv([["Device", goNode(d.id)], ["Type", p.type ?? ""], ["Speeds", p.speeds?.length ? p.speeds.map((x) => x + "G").join(", ") : ""],
        ["Transceiver", p.transceiver ?? ""], ["Reported by device", p.reported ? "yes" : "no (only configured)"]]),
      res ? controlsFor(res) : null,
      g_().segments.some((sg) => sg.members.some((m) => m.device === d.id && (m.ports ?? []).includes(p.name)))
        ? h("div", { class: "row topo-controls" }, h("button", { class: "small primary", title: "Trace a frame from the host behind this port", onclick: () => openTraceBar({ node: d.id, port: p.name }) }, "Trace from here…")) : null,
      f ? section("Configured by Interface " + f.name,
        kv([["Resource", goRes(f.id)], ["Type", f.type ?? ""], ["Admin state", f.adminState ?? ""],
          ["Operational", f.operational === "True" ? "up" : f.operational === "False" ? "down" : "unknown"],
          ["Description", f.description ?? ""], ["MTU", f.mtu ? String(f.mtu) : ""],
          ["IPv4", (f.ipv4 ?? []).join(", ")], ["IPv6", (f.ipv6 ?? []).join(", ")], ["Unnumbered", f.unnumbered ?? ""], ["Member of", f.memberOf ?? ""],
          ["Runs", f.protocols?.length ? h("div", {}, ...f.protocols.map((x) => h("div", {}, x))) : ""],
          ["Not ready", f.ready !== "True" ? [f.reason, f.message].filter(Boolean).join(": ") : ""]]))
        : h("p", { class: "muted" }, "No Interface object configures this port; the operator leaves it alone."),
      ls.length ? section("Links", h("div", { class: "topo-list" }, ...ls.map((l) => h("div", {}, goLink(l), " ", linkTag(l))))) : null,
      f?.neighbors?.length ? section("LLDP neighbors (operator)", h("table", { class: "topo-table" },
        ...f.neighbors.map((n) => h("tr", {}, h("td", {}, n.systemName || n.chassisId || "?"), h("td", {}, n.portId ?? ""), h("td", {}, n.validation ? tag(n.validation, n.validation === "Verified" ? "tag-ok" : "tag-warn") : ""))))) : null,
      f?.referencedBy?.length ? section("Referenced by", h("div", { class: "topo-list" }, ...f.referencedBy.map((id) => h("div", {}, goRes(id))))) : null,
      f ? section("Conditions", conds(f.conditions)) : null,
      res ? h("details", { class: "topo-sec" }, h("summary", {}, "Spec"), json(res.spec)) : null,
    ];
  }

  function linkView(l: TopoLink): Child[] {
    const end = (e: TopoLink["a"]) => {
      const f = ifaceOf(e);
      return section(nodeName(e.node) + " " + e.port,
        kv([["Port", e.node.startsWith("ext:") ? `${e.port} (not managed)` : goPort(e.node, e.port)],
          ["Interface", e.iface ? goRes(e.iface) : "—"],
          ["Address", [...(f?.ipv4 ?? []), ...(f?.ipv6 ?? [])].join(", ")],
          ["State", f ? `admin ${f.adminState ?? "?"}, oper ${f.operational === "True" ? "up" : f.operational === "False" ? "down" : "unknown"}` : ""]]));
    };
    return [
      h("h3", {}, "Link ", linkTag(l)),
      h("p", { class: "small" }, LINK_TEXT[l.state] ?? l.state),
      l.detail ? h("p", { class: "small err" }, l.detail) : null,
      end(l.a), end(l.b),
      section("Where it comes from", h("ul", { class: "small topo-sources" }, ...l.sources.map((x) => h("li", {}, x)))),
    ];
  }

  const g_ = () => graph!;
  const sessTag = (x: { state: string }) => h("span", { class: "tag ss-tag st-" + x.state, title: SESS_TEXT[x.state] ?? TUN_TEXT[x.state] }, x.state);
  const goSess = (x: TopoSession, from?: string) => {
    const other = from ? (x.a.node === from ? x.b : x.a) : undefined;
    return h("button", { class: "link small", onclick: () => select({ t: "sess", id: x.id }, true) },
      other ? `${protoLabel(x.proto)} → ${sessEnd(other)}` : `${protoLabel(x.proto)} ${sessEnd(x.a)} — ${sessEnd(x.b)}`);
  };
  const goSeg = (sg: TopoSegment) => h("button", { class: "link small", onclick: () => select({ t: "seg", id: sg.id }, true) }, `VNI ${sg.vni} (${sg.type}${sg.vrf ? " " + sg.vrf : ""})`);
  const sessList = (xs: TopoSession[], from?: string) => xs.length
    ? h("div", { class: "topo-list" }, ...xs.map((x) => h("div", {}, goSess(x, from), " ", sessTag(x))))
    : h("p", { class: "muted small" }, "No sessions.");
  const segList = (xs: TopoSegment[], dev?: string) => xs.length
    ? h("div", { class: "topo-list" }, ...xs.map((sg) => { const m = dev ? sg.members.find((y) => y.device === dev) : undefined;
      return h("div", {}, goSeg(sg), " ", m ? readyTag(m.ready, m.reason) : h("span", { class: "muted small" }, `${sg.members.length} devices`)); }))
    : h("p", { class: "muted small" }, "No VNIs.");

  const countStates = (xs: TopoSession[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x.state, (m.get(x.state) ?? 0) + 1);
    return m.size ? h("span", {}, ...[...m].map(([st, n]) => h("span", { class: "tag ss-tag st-" + st, title: SESS_TEXT[st] }, `${n} ${st}`))) : "none";
  };
  const showLayer = (l: Layer, text: string) => layer_() !== l
    ? h("button", { class: "small", onclick: () => { layerSel.value = l; store.set("layer", l); draw(); renderSide(); } }, text) : null;

  function underlaySummary(g: TopoGraph): Child[] {
    const xs = g.sessions.filter((x) => !overlaySess(x));
    if (!xs.length) return [];
    const bad = xs.filter((x) => x.state !== "up");
    const rps = g.devices.filter((d) => d.routing?.rp?.length).map((d) => d.name);
    return [section("Underlay",
      h("p", { class: "muted small" }, "The routed fabric: it carries the VXLAN packets between the VTEPs."),
      kv([["OSPF / IS-IS adjacencies", countStates(xs.filter((x) => x.proto !== "bgp"))], ["BGP (IP unicast)", countStates(xs.filter((x) => x.proto === "bgp"))],
        ["PIM rendezvous points", rps.join(", ")]]),
      bad.length ? h("div", {}, h("div", { class: "muted small" }, "Not up"), sessList(bad)) : h("p", { class: "muted small" }, "Every adjacency and session is up."),
      showLayer("underlay", "Show the underlay"))];
  }

  function overlaySummary(g: TopoGraph): Child[] {
    if (!g.segments.length && !g.devices.some((d) => d.overlay)) return [];
    const vteps = g.devices.filter((d) => d.overlay?.vtep);
    const bgws = g.devices.filter((d) => d.overlay?.bgw);
    const evpn = g.sessions.filter(overlaySess);
    const bad = evpn.filter((x) => x.state !== "up");
    return [section("Overlay",
      h("p", { class: "muted small" }, "What rides on the underlay: EVPN sessions tell each VTEP which hosts are behind which VTEP; VXLAN carries the frames."),
      kv([["EVPN sessions", countStates(evpn)], ["VTEPs", vteps.map((d) => d.name).join(", ") || "none"], ["Border gateways", bgws.map((d) => d.name).join(", ")]]),
      bad.length ? h("div", {}, h("div", { class: "muted small" }, "EVPN sessions not up"), sessList(bad)) : null,
      segList(g.segments),
      showLayer("overlay", "Show the overlay"))];
  }

  function sessView(x: TopoSession): Child[] {
    const end = (e: TopoSession["a"], title: string) => section(title,
      kv([["Node", e.node.startsWith("ext:") ? `${nodeName(e.node)} (not managed)` : goNode(e.node)],
        ["Port", e.port && !e.node.startsWith("ext:") ? goPort(e.node, e.port) : e.port ?? ""],
        ["Address", e.address ?? ""], ["AS", e.asn ? String(e.asn) : ""], ["Role", e.role ?? ""],
        ["Reports", e.state ?? (e.res ? "no state" : "")],
        ["Configured by", e.res ? goRes(e.res) : e.node.startsWith("ext:") ? "not managed" : h("span", { class: "err" }, "nothing on this end")]]));
    const link = x.link ? g_().links.find((l) => l.id === x.link) : undefined;
    return [
      h("h3", {}, x.proto === "bgp" ? "BGP session " : `${protoLabel(x.proto)} adjacency `, sessTag(x)),
      h("p", { class: "small" }, SESS_TEXT[x.state] ?? x.state),
      x.detail ? h("p", { class: "small err" }, x.detail) : null,
      x.info?.length ? h("p", { class: "small" }, x.info.join(" · ")) : null,
      link ? kv([["Over link", h("span", {}, goLink(link), " ", linkTag(link))]]) : null,
      end(x.a, nodeName(x.a.node)), end(x.b, nodeName(x.b.node)),
      section("Where it comes from", h("ul", { class: "small topo-sources" }, ...x.sources.map((y) => h("li", {}, y)))),
    ];
  }

  function segView(sg: TopoSegment): Child[] {
    return [
      h("h3", {}, `VNI ${sg.vni} `, tag(sg.type === "L2" ? "L2 (bridged)" : "L3 (routed)")),
      kv([["VRF", sg.vrf ?? ""], ["BUM traffic", sg.group ? `multicast group ${sg.group}` : "ingress replication (or not set)"],
        ["Devices", String(sg.members.length)],
        ["EVPN domains", sg.domains.length ? sg.domains.map((d) => "of " + d).join(", ") : "none (no BGP session carries L2VPN EVPN)"],
        ["Tunnels", `${sg.tunnels.filter((t) => t.kind === "fabric").length} within a domain, ${sg.tunnels.filter((t) => t.kind === "multisite").length} between border gateways`]]),
      sg.detail ? h("p", { class: "small err" }, sg.detail) : null,
      h("p", { class: "muted small" }, "A frame from a host enters a member's VLAN on one of its carrying ports, is wrapped in VXLAN with this VNI at that device's VTEP, crosses the underlay to the destination VTEP, and is unwrapped into the same VLAN there. Between sites, the border gateway unwraps it and wraps it again towards the other site's border gateway."),
      h("p", { class: "muted small" }, "An EVPN domain is a set of devices that exchange EVPN routes over BGP (L2VPN EVPN), named after its first device. VTEPs build tunnels only within their domain; domains are joined only through border gateways."),
      h("table", { class: "topo-table" },
        h("tr", {}, ...["Device", "Domain", "VLAN", "VTEP", "Ports", "State"].map((t) => h("th", {}, t))),
        ...sg.members.map((m) => h("tr", {},
          h("td", {}, goNode(m.device), m.bgw ? " " : null, m.bgw ? tag("BGW") : null), h("td", { class: "small" }, m.domain ?? "—"),
          h("td", {}, m.vlan ? String(m.vlan) : "—"), h("td", { class: "mono" }, m.vtep ?? "—"),
          h("td", {}, ...(m.ports ?? []).map((p) => h("span", {}, goPort(m.device, p), " "))),
          h("td", {}, readyTag(m.ready, m.reason), m.detail ? h("div", { class: "muted small" }, m.detail) : null)))),
      traceForm(sg),
      section("Objects", h("div", { class: "topo-list" }, ...sg.members.flatMap((m) => m.res.map((id) => h("div", {}, goRes(id)))))),
      vniSel.value !== sg.id && layer_() === "overlay" ? h("button", { class: "small", onclick: () => { vniSel.value = sg.id; store.set("vni", sg.id); draw(); } }, "Draw only this VNI") : null,
    ];
  }

  function tunView(t: Tunnel): Child[] {
    const a = devById(t.a), b = devById(t.b);
    return [
      h("h3", {}, t.kind === "multisite" ? "Multi-site VXLAN tunnel " : "VXLAN tunnel ", sessTag(t)),
      h("p", { class: "small" }, TUN_TEXT[t.state]),
      t.kind === "multisite" ? h("p", { class: "small" }, "Between border gateways of two EVPN domains, over the DCI: each BGW unwraps the frames from its own fabric and wraps them again towards the other site.") : null,
      kv([["From", h("span", {}, goNode(t.a), ` VTEP ${a?.overlay?.vtep ?? "?"}`)], ["To", h("span", {}, goNode(t.b), ` VTEP ${b?.overlay?.vtep ?? "?"}`)]]),
      h("p", { class: "muted small" }, "With BGP host reachability, the tunnel isn't configured as such: it exists because both VTEPs advertise the same VNI in EVPN. Its packets travel the underlay between the two VTEP addresses."),
      section("VNIs", segList(g_().segments.filter((sg) => t.vnis.includes(sg.vni)))),
    ];
  }

  // ----- path trace (phase 6a) -----
  let trace: TraceResult | null = null;
  let traceBranch = 0;
  // a lab capture (capture-path.sh, format canopy-captures/v1) compared with the trace
  interface CaptureFile { format: string; source?: string; destination?: string; ping?: { sent: number; received: number } | null;
    captures: { node: string; port: string; frames: number; vxlan?: number; samples?: { vni?: number; outer?: string; inner?: string; what?: string; vlan?: number }[] }[] }
  let capture: CaptureFile | null = null;
  // per link: what the capture saw on it (both ends summed per direction of the outer header)
  interface LinkSeen { frames: number; forward: boolean; reverse: boolean; samples: string[] }
  function captureByLink(g: TopoGraph): Map<string, LinkSeen> {
    const out = new Map<string, LinkSeen>();
    if (!capture || !trace) return out;
    const vteps = /(\d+\.\d+\.\d+\.\d+) → (\d+\.\d+\.\d+\.\d+)/.exec(trace.paths[0]?.[0]?.headers.find((x) => x.outer && x.layer === "IPv4")?.text ?? "");
    const byName = (n: string) => g.devices.find((d) => d.name === n || d.hostname === n)?.id ?? (g.externals.find((e) => e.name === n)?.id);
    for (const c of capture.captures) {
      if (!c.frames) continue;
      const node = byName(c.node);
      if (!node) continue;
      for (const l of linksOf(node, c.port)) {
        const x = out.get(l.id) ?? { frames: 0, forward: false, reverse: false, samples: [] };
        x.frames = Math.max(x.frames, c.frames);
        for (const sm of c.samples ?? []) {
          if (vteps && sm.outer === `${vteps[1]} > ${vteps[2]}`) x.forward = true;
          if (vteps && sm.outer === `${vteps[2]} > ${vteps[1]}`) x.reverse = true;
          const txt = [sm.outer ? `outer ${sm.outer}` : "", sm.vni ? `VNI ${sm.vni}` : "", sm.vlan ? `VLAN ${sm.vlan}` : "", sm.inner ? `inner ${sm.inner}` : "", sm.what ?? ""].filter(Boolean).join(", ");
          if (txt && !x.samples.includes(txt)) x.samples.push(txt);
        }
        out.set(l.id, x);
      }
    }
    return out;
  }

  async function loadCapture() {
    const ta = h("textarea", { class: "code edit-yaml", rows: 12, placeholder: "Paste the JSON that capture-path.sh printed, or choose its file" }) as HTMLTextAreaElement;
    const file = h("input", { type: "file", accept: ".json,application/json" }) as HTMLInputElement;
    file.addEventListener("change", async () => { const f = file.files?.[0]; if (f) ta.value = await f.text(); });
    const out = h("div", { class: "edit-out" });
    const body = h("div", {},
      h("p", { class: "small" }, "In the lab, send traffic and capture on every link with ", h("code", {}, "capture-path.sh"), " (on the station: ",
        h("code", {}, "bash capture-path.sh cis-az1-host01 192.168.10.2 > capture.json"), "), then load its output here. The drawing then marks the links the frames really crossed."),
      file, ta, out);
    const done = await modal("Compare with a capture", body, [{ label: "Compare", value: "ok", primary: true }], {
      wide: true,
      keepOpen: async () => {
        clear(out);
        try {
          const c = JSON.parse(ta.value) as CaptureFile;
          if (c.format !== "canopy-captures/v1" || !Array.isArray(c.captures)) throw new Error("not a capture-path.sh result (format canopy-captures/v1)");
          capture = c;
          return false;
        } catch (e) { append(out, h("p", { class: "small err" }, errText(e))); return true; }
      },
    });
    if (done === "ok") { draw(); renderSide(); }
  }

  function captureSection(g: TopoGraph, t: TraceResult): Child {
    if (!capture) return section("Real traffic (lab)", h("p", { class: "muted small" }, "Compare this computed path with frames captured in the lab."),
      h("button", { class: "small", onclick: () => loadCapture() }, "Compare with a capture…"));
    const seen = captureByLink(g);
    const predicted = new Set(t.paths.flatMap((p) => p.map((x) => x.link).filter((x): x is string => !!x)));
    // which computed paths the frames took, per direction
    const took = (dir: "forward" | "reverse") => t.paths.map((p, i) => [i, p] as const)
      .filter(([, p]) => p.some((x) => x.link) && p.every((x) => !x.link || seen.get(x.link)?.[dir])).map(([i]) => i + 1);
    const fwd = took("forward"), rev = took("reverse");
    const unexpected = [...seen].filter(([id, x]) => !predicted.has(id) && (x.forward || x.reverse));
    const linkName = (id: string) => { const l = g.links.find((x) => x.id === id); return l ? `${epText(l.a)} — ${epText(l.b)}` : id; };
    return section("Real traffic (lab)",
      h("p", { class: "small" }, `${capture.source ?? "?"} → ${capture.destination ?? "?"}`, capture.ping ? `: ${capture.ping.received}/${capture.ping.sent} pings answered` : ""),
      t.paths.length ? h("p", { class: "small" },
        fwd.length ? `Towards the destination the frames took path ${fwd.join(", ")}` : "No computed path was seen end to end towards the destination",
        rev.length ? `; the replies came back over path ${rev.join(", ")} (each direction is hashed on its own).` : ".") : null,
      unexpected.length ? h("p", { class: "small err" }, "Seen on links the trace doesn't predict: ", unexpected.map(([id]) => linkName(id)).join("; ")) : null,
      h("table", { class: "topo-table" }, h("tr", {}, ...["Link", "Frames", "Seen", ""].map((x) => h("th", {}, x))),
        ...[...seen].map(([id, x]) => h("tr", {}, h("td", { class: "small" }, linkName(id)), h("td", {}, String(x.frames)),
          h("td", { class: "small" }, [x.forward ? "to destination" : "", x.reverse ? "replies" : ""].filter(Boolean).join(", ") || (x.samples.length ? "host side" : "")),
          h("td", { class: "muted small" }, x.samples.slice(0, 2).join(" | "))))),
      h("div", { class: "row topo-controls" }, h("button", { class: "small", onclick: () => loadCapture() }, "Load another capture"),
        h("button", { class: "small", onclick: () => { capture = null; draw(); renderSide(); } }, "Remove the capture")));
  }
  // per segment: the hosts the devices learned (MAC tables)
  const macs = new Map<string, { mac: string; dev: string; port: string; remote?: string }[]>();

  // the links between the trace's end ports and the hosts behind them
  function traceEnds(): TopoLink[] {
    if (!trace) return [];
    const out: TopoLink[] = [];
    for (const e of [trace.from, trace.to]) out.push(...linksOf(e.node, e.port).filter((l) => l.a.node.startsWith("ext:") || l.b.node.startsWith("ext:")));
    return out;
  }

  // every place a frame can start or end: each port carrying a VNI, named by
  // the host behind it when there is one
  interface TraceEndOpt { key: string; vni: number; end: TraceEnd; label: string; host?: string }
  function traceEndOpts(): TraceEndOpt[] {
    if (!graph) return [];
    const out: TraceEndOpt[] = [];
    for (const sg of graph.segments) for (const m of sg.members) for (const port of m.ports ?? []) {
      const host = linksOf(m.device, port).map((l) => (l.a.node === m.device ? l.b : l.a)).find((e) => e.node.startsWith("ext:"));
      const where = `${nodeName(m.device)} ${port}`;
      out.push({ key: `${sg.vni}|${m.device}|${port}`, vni: sg.vni, end: { node: m.device, port }, host: host?.node,
        label: (host ? `${nodeName(host.node)} (${where})` : where) + (graph.segments.length > 1 ? ` · VNI ${sg.vni}` : "") });
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }

  // ----- picking the ends on the drawing -----
  // while picking: where the frame starts, once clicked: every end the
  // clicked host or port stands for (a trunk carries several VNIs, a host may
  // hang off two ports); which VNI is settled with the destination
  let pick: { from?: TraceEndOpt[]; key?: string } | null = null;
  // what can be clicked: "d:device" (a switch: every port of it carrying a
  // VNI), "p:device|port" (one such port) or "h:ext:…" (the host behind one),
  // with the ends each stands for; after the start, only the ends sharing a
  // VNI with it
  let pickables = new Map<string, TraceEndOpt[]>();
  const pickKeys = (o: TraceEndOpt) => ["d:" + o.end.node, "p:" + o.end.node + "|" + o.end.port, ...(o.host ? ["h:" + o.host] : [])];
  function pickTargets(): Map<string, TraceEndOpt[]> {
    const m = new Map<string, TraceEndOpt[]>();
    if (!pick) return m;
    const vnis = new Set(pick.from?.map((o) => o.vni));
    for (const o of traceEndOpts()) {
      if (pick.from && !vnis.has(o.vni)) continue;
      for (const k of pickKeys(o)) (m.get(k) ?? m.set(k, []).get(k)!).push(o);
    }
    return m;
  }
  // the clicked start (A)
  const isStart = (k: string) => !!pick?.from && pick.key === k;
  // what a clicked switch, port or host is called
  const keyName = (k: string) => (k.startsWith("p:") ? k.slice(2).split("|").map((x, i) => (i ? x : nodeName(x))).join(" ") : nodeName(k.slice(2)));
  const endText = (o: TraceEndOpt) => (o.host ? `${nodeName(o.host)} (${nodeName(o.end.node)} ${o.end.port})` : `${nodeName(o.end.node)} ${o.end.port}`);
  const vniList = (os: TraceEndOpt[]) => [...new Set(os.map((o) => o.vni))].sort((a, b) => a - b).join(", ");
  const sameEnd = (a: TraceEndOpt, b: TraceEndOpt) => a.end.node === b.end.node && a.end.port === b.end.port;
  // markPick makes a host or port clickable while picking (pulsing), or marks
  // it as the start (A); x, y: its corner, where the mark goes
  function markPick(gEl: SVGElement, k: string, x: number, y: number) {
    if (!pick) return;
    const os = pickables.get(k);
    const start = isStart(k);
    if (!os && !start) return;
    gEl.classList.add(start ? "picked" : "pickable");
    gEl.setAttribute("data-pick", k);
    const t = gEl.querySelector("title");
    if (t) t.textContent = start ? `${keyName(k)} (VNI ${vniList(pick.from!)})\nWhere the frame starts (A); click it again to trace between its own ports`
      : `${keyName(k)} (VNI ${vniList(os!)})\nClick: ${pick.from ? "the frame goes here, and it traces" : "the frame starts here"}`;
    if (start) gEl.append(s("g", { class: "pick-badge" }, s("circle", { cx: x, cy: y, r: 8 }), s("text", { x, y: y + 3.5, "text-anchor": "middle" }, "A")));
  }
  function startPicking(from?: TraceEndOpt[], key?: string) {
    pick = { from: from?.length ? from : undefined, key: from?.length ? key ?? pickKeys(from[0])[1] : undefined };
    if (from?.length) { traceFrom.value = from[0].key; fillTraceTo(); }
    showPick();
    draw();
  }
  function stopPicking() {
    pick = null;
    showPick();
    draw();
  }
  // the hint in the trace bar, and the pick button's state
  function showPick(note = "") {
    pickBtn.classList.toggle("on", !!pick);
    if (!pick) { pickHintEl.textContent = note; return; }
    const f = pick.from;
    pickHintEl.textContent = note || (!f ? "Click where the frame starts: a pulsing switch, host or port (Esc to stop)"
      : `From ${keyName(pick.key!)}: click where it goes, and it traces (Esc to stop)`);
  }
  // pickAt: the first click takes the start, the second the destination
  // (which may be the same node: between its own ports) and traces
  function pickAt(k: string) {
    if (!pick) return;
    if (!pick.from) { const os = pickables.get(k) ?? []; if (os.length) startPicking(os, k); return; }
    const os = isStart(k) ? pick.from : pickables.get(k) ?? [];
    // the VNI: the one shown in the toolbar when both carry it, else the
    // lowest they share (the lists in the bar offer the others); between two
    // switches, two different hosts before one host's two links
    const shown = graph?.segments.find((sg) => sg.id === vniSel.value)?.vni;
    const oneHost = (p: { f: TraceEndOpt; o: TraceEndOpt }) => (!!p.f.host && p.f.host === p.o.host ? 1 : 0);
    const pairs = pick.from.flatMap((f) => os.filter((o) => o.vni === f.vni && !sameEnd(o, f)).map((o) => ({ f, o })))
      .sort((a, b) => (a.f.vni === shown ? -1 : 0) - (b.f.vni === shown ? -1 : 0) || a.f.vni - b.f.vni || oneHost(a) - oneHost(b));
    const best = pairs[0];
    if (!best) { showPick(`${keyName(pick.key!)} has no other port on the same VNI: click another switch, host or port (Esc to stop)`); return; }
    const shared = [...new Set(pairs.map((p) => p.f.vni))];
    traceFrom.value = best.f.key;
    fillTraceTo();
    traceTo.value = best.o.key;
    pick = null;
    showPick(`Traced ${endText(best.f)} → ${endText(best.o)} on VNI ${best.f.vni}` + (shared.length > 1 ? `; both also carry ${shared.filter((v) => v !== best.f.vni).join(", ")} (choose in the lists)` : ""));
    runTrace(best.f.vni, best.f.end, best.o.end);
  }
  const endOf = (key: string) => traceEndOpts().find((o) => o.key === key);
  function fillTraceTo() {
    const f = endOf(traceFrom.value);
    const keep = traceTo.value;
    clear(traceTo);
    for (const o of traceEndOpts()) if (f && o.vni === f.vni && o.key !== f.key) traceTo.append(h("option", { value: o.key }, o.label));
    if ([...traceTo.options].some((o) => o.value === keep)) traceTo.value = keep;
  }
  function openTraceBar(from?: TraceEnd) {
    const opts = traceEndOpts();
    if (!opts.length) { toast("No port carries a VNI's VLAN: there is nothing to trace (the overlay needs VLANs mapped to VNIs and host ports carrying them)", "err"); return; }
    clear(traceFrom);
    for (const o of opts) traceFrom.append(h("option", { value: o.key }, o.label));
    const start = from ? opts.filter((o) => o.end.node === from.node && o.end.port === from.port) : [];
    if (start.length) traceFrom.value = start[0].key;
    fillTraceTo();
    traceBar.hidden = false;
    // and on the drawing: what can be picked pulses (from a port: where it goes)
    startPicking(start);
  }

  async function runTrace(vni: number, from: TraceEnd, to: TraceEnd) {
    try {
      trace = (await opApi.trace(ctx.options(), vni, from, to, nsSel.value)).trace;
      traceBranch = 0;
      select({ t: "trace" }, true);
    } catch (e) { toast(errText(e), "err"); }
  }

  // the MAC tables of a segment's members, read over gNMI (NX-OS paths)
  async function readMacs(sg: TopoSegment) {
    const found: { mac: string; dev: string; port: string; remote?: string }[] = [];
    const errors: string[] = [];
    for (const m of sg.members) {
      const d = devById(m.device);
      if (!d || !m.vlan) continue;
      const nxos = /cisco/i.test(d.provider ?? ""), srl = /srlinux|nokia/i.test(d.provider ?? "");
      if (!nxos && !srl) { errors.push(`${d.name}: reading MAC tables is implemented for NX-OS and SR Linux`); continue; }
      if (srl) {
        // SR Linux: every MAC-VRF's table; an entry's destination is a
        // subinterface ("ethernet-1/1.0") or a VXLAN tunnel with the remote VTEP
        try {
          const sid = await ctx.session(d.namespace, d.name);
          const res = await api.get(sid, ["/network-instance/bridge-table/mac-table/mac"], "ALL", "");
          const walk = (v: unknown) => {
            if (Array.isArray(v)) { v.forEach(walk); return; }
            if (!v || typeof v !== "object") return;
            const o = v as Record<string, unknown>;
            if (typeof o.address === "string" && typeof o.destination === "string") {
              const dest = o.destination;
              const ip = /(\d+\.\d+\.\d+\.\d+)/.exec(dest)?.[1];
              const remote = /vxlan|vtep/i.test(dest) ? ip ?? dest : undefined;
              found.push({ mac: o.address, dev: m.device, port: remote ? dest : dest.replace(/\.\d+$/, ""), remote });
              return;
            }
            Object.values(o).forEach(walk);
          };
          walk(res.data);
        } catch (e) { errors.push(`${d.name}: ${errText(e)}`); }
        continue;
      }
      try {
        const sid = await ctx.session(d.namespace, d.name);
        const res = await api.get(sid, ["/System/mac-items/table-items/vlan-items"], "ALL", "");
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = res.data as any;
        const list = data?.System?.["mac-items"]?.["table-items"]?.["vlan-items"]?.["MacAddressEntry-list"] ?? [];
        for (const e of list as Record<string, unknown>[]) {
          if (String(e.vlan) !== `vlan-${m.vlan}` || e.type === "gateway") continue;
          const port = String(e.port ?? "");
          const ip = /(\d+\.\d+\.\d+\.\d+)/.exec(port)?.[1];
          found.push({ mac: String(e.macAddress), dev: m.device, port, remote: /^nve/i.test(port) ? ip ?? port : undefined });
        }
      } catch (e) { errors.push(`${d.name}: ${errText(e)}`); }
    }
    macs.set(sg.id, found);
    if (errors.length) toast(errors.join("\n"), "err");
    renderSide();
  }

  function traceForm(sg: TopoSegment) {
    const ends: TraceEnd[] = sg.members.flatMap((m) => (m.ports ?? []).map((p) => ({ node: m.device, port: p })));
    if (!ends.length) return section("Trace a frame", h("p", { class: "muted small" }, "No port carries this VNI's VLAN, so there is nothing to trace from."));
    const opt = (e: TraceEnd) => h("option", { value: e.node + "|" + e.port }, `${nodeName(e.node)} ${e.port}`);
    const fromSel = h("select", {}, ...ends.map(opt)) as HTMLSelectElement;
    const toSel = h("select", {}, ...ends.map(opt)) as HTMLSelectElement;
    if (ends.length > 1) toSel.selectedIndex = 1;
    const parse = (v: string): TraceEnd => { const i = v.lastIndexOf("|"); return { node: v.slice(0, i), port: v.slice(i + 1) }; };
    const learned = macs.get(sg.id);
    return section("Trace a frame",
      h("p", { class: "muted small" }, "From a port carrying the VNI to another: every hop, the headers on each stretch, where the frame is wrapped in VXLAN and unwrapped, and every equal-cost underlay path. Computed from the cluster's objects; no device is contacted."),
      h("div", { class: "row topo-controls" }, h("label", { class: "small" }, "From ", fromSel), h("label", { class: "small" }, "to ", toSel),
        h("button", { class: "small primary", onclick: () => runTrace(sg.vni, parse(fromSel.value), parse(toSel.value)) }, "Trace")),
      h("div", { class: "row topo-controls" },
        h("button", { class: "small", title: "Read the members' MAC tables over gNMI (read-only) to see which hosts are behind which port", onclick: () => readMacs(sg) },
          learned ? "Read the MAC tables again" : "Find hosts in the MAC tables")),
      learned ? (learned.length ? h("table", { class: "topo-table" }, h("tr", {}, ...["MAC", "Device", "Learned on", ""].map((x) => h("th", {}, x))),
        ...learned.map((x) => h("tr", {}, h("td", { class: "mono small" }, x.mac), h("td", {}, goNode(x.dev)),
          h("td", { class: "small" }, x.remote ? `remote VTEP ${x.remote}` : x.port),
          h("td", {}, !x.remote ? h("button", { class: "link small", title: "Trace from the selected port to this host", onclick: () => runTrace(sg.vni, parse(fromSel.value), { node: x.dev, port: x.port }) }, "trace to") : null))))
        : h("p", { class: "muted small" }, "No host MACs learned in the VNI's VLAN: hosts are learned while they send traffic.")) : null);
  }

  const WRAP: Record<string, string> = { encap: "wraps in VXLAN", decap: "unwraps", reencap: "unwraps and wraps again" };
  const headerStack = (hs: TraceResult["paths"][number][number]["headers"]) =>
    h("div", { class: "hdr-stack" }, ...hs.map((x) => h("div", { class: "hdr" + (x.outer ? " outer" : "") }, h("b", {}, x.layer), " ", x.text)));

  function traceView(t: TraceResult): Child[] {
    const p = t.paths[traceBranch] ?? [];
    const kindText: Record<string, string> = { local: "on one device", fabric: "within one EVPN domain", multisite: "between sites, through the border gateways", blocked: "no path" };
    return [
      h("h3", {}, "Frame trace ", tag(kindText[t.kind] ?? t.kind, t.kind === "blocked" ? "tag-warn" : "")),
      h("p", { class: "small" }, `VNI ${t.vni}${t.vlan ? ` (VLAN ${t.vlan})` : ""}: `,
        t.fromHost ? h("b", {}, t.fromHost + " ") : null, "(", goPort(t.from.node, t.from.port), ") → ",
        t.toHost ? h("b", {}, t.toHost + " ") : null, "(", goPort(t.to.node, t.to.port), ")"),
      t.blocked ? h("p", { class: "small err" }, t.blocked) : null,
      ...(t.notes ?? []).map((n) => h("p", { class: "muted small" }, n)),
      t.paths.length > 1 ? h("div", { class: "row topo-controls" }, ...t.paths.map((_, i) => h("button", { class: "small" + (i === traceBranch ? " primary" : ""),
        onclick: () => { traceBranch = i; draw(); renderSide(); } }, h("span", { class: `swatch tc${i % TRACE_COLORS}` }),
        ` Path ${i + 1}: via ${t.paths[i].filter((x) => x.role === "spine (transit)" || x.role === "border gateway" || x.role.startsWith("DCI")).map((x) => nodeName(x.node)).join(", ") || "direct"}`))) : null,
      ...p.map((hop, i) => h("div", { class: "trace-hop" + (hop.wrap ? " wrap-" + hop.wrap : "") },
        h("div", { class: "trace-hop-head" }, h("span", { class: "trace-n" }, String(i + 1)), " ", hop.node.startsWith("ext:") ? nodeName(hop.node) : goNode(hop.node),
          " ", h("span", { class: "muted small" }, hop.role), hop.wrap ? h("span", { class: "tag trace-wrap" }, WRAP[hop.wrap] ?? hop.wrap) : null,
          h("span", { class: "tag layer-tag", title: "The layer this hop works at" },
            hop.role.includes("host") ? "host" : hop.wrap ? "overlay ↔ underlay" : hop.role === "bridge" ? "L2" : "underlay")),
        h("div", { class: "small" }, [hop.in ? `in ${hop.in}` : "", hop.out ? `out ${hop.out}` : ""].filter(Boolean).join(" · ")),
        h("div", { class: "small" }, hop.action),
        hop.headers?.length ? h("details", { class: "small", open: !!hop.wrap || i === p.length - 1 },
          h("summary", {}, i === p.length - 1 ? "Headers as it leaves to the host" : "Headers on the next stretch"), headerStack(hop.headers)) : null)),
      captureSection(g_(), t),
      t.bum ? section("Broadcasts and unknown unicast (ARP)", h("p", { class: "small" }, t.bum.text)) : null,
      h("div", { class: "row topo-controls" }, h("button", { class: "small", onclick: () => { trace = null; select({ t: "cluster" }); } }, "Clear the trace")),
    ];
  }

  // the trace on the drawing: the chosen path in bold with a dot running along it
  // the trace on the drawing: every equal-cost path in its own colour with a
  // dot running along it; the chosen one bold, on top
  // how many path colours there are (tc0 … tc5 in style.css)
  const TRACE_COLORS = 6;
  function drawTrace(g: TopoGraph, linkPath: Map<string, string>, into: SVGGElement) {
    const t = trace;
    if (!t || !t.paths.length) return;
    const nums = (d: string) => (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);
    // a link's path, turned to start at the given end
    const along = (l: TopoLink, node: string, port: string) => {
      const d = linkPath.get(l.id);
      if (!d) return "";
      if (l.a.node === node && portKey(l.a.port) === portKey(port)) return d;
      const n = nums(d);
      return n.length < 8 ? d : `M${n[6]},${n[7]} C${n[4]},${n[5]} ${n[2]},${n[3]} ${n[0]},${n[1]}`;
    };
    const order = t.paths.map((_, i) => i).filter((i) => i !== traceBranch).concat(traceBranch);
    for (const i of order) {
      const segs: string[] = [];
      for (const hop of t.paths[i]) {
        if (!hop.link || !hop.out) continue;
        const l = g.links.find((x) => x.id === hop.link);
        if (l) segs.push(along(l, hop.node, hop.out));
      }
      const d = segs.filter(Boolean).map((x, j) => (j === 0 ? x : x.replace(/^M/, "L"))).join(" ");
      if (!d) continue;
      // its colour: a class (the CSP allows no inline styles)
      const color = ` tc${i % TRACE_COLORS}`;
      const chosen = i === traceBranch;
      const el = s("path", { class: "trace-path" + color + (chosen ? " sel" : ""), d },
        s("title", {}, `Path ${i + 1}: via ${t.paths[i].filter((x) => x.role === "spine (transit)" || x.role === "border gateway").map((x) => nodeName(x.node)).join(", ") || "direct"}`));
      el.addEventListener("click", clicked(() => { traceBranch = i; draw(); renderSide(); }));
      into.append(el);
      const dot = s("circle", { class: "trace-dot" + color, r: chosen ? 6 : 4.5 });
      dot.append(s("animateMotion", { dur: `${Math.max(2, segs.length * 0.8)}s`, repeatCount: "indefinite", path: d, begin: `${i * 0.35}s` }));
      into.append(dot);
    }
    // the links the lab capture saw frames on: green to the destination, blue replies
    for (const [id, x] of captureByLink(g)) {
      const ld = linkPath.get(id);
      if (!ld) continue;
      into.append(s("path", { class: "cap-seen" + (x.forward ? " fwd" : "") + (x.reverse ? " rev" : ""), d: ld },
        s("title", {}, `${x.frames} frames captured${x.forward ? ", towards the destination" : ""}${x.reverse ? ", replies" : ""}\n${x.samples.slice(0, 3).join("\n")}`)));
    }
  }

  function extView(e: TopoExternal): Child[] {
    return [
      h("h3", {}, e.name, " ", tag("not managed")),
      h("p", { class: "muted small" }, "A neighbor without a Device object in this cluster: named by an interface-neighbor-raw annotation or seen by LLDP."),
      kv([["Chassis ID", e.chassisId ?? ""], ["Ports", e.ports.join(", ")]]),
      section("Links", h("div", { class: "topo-list" }, ...linksOf(e.id).map((l) => h("div", {}, goLink(l), " ", linkTag(l))))),
      g_().sessions.some((x) => x.a.node === e.id || x.b.node === e.id) ? section("Sessions", sessList(g_().sessions.filter((x) => x.a.node === e.id || x.b.node === e.id), e.id)) : null,
    ];
  }

  // ----- controls: every change goes through the operator's objects, is
  // dry-run first (validation and the operator's webhooks, nothing stored), and
  // shows what it changes before it is applied -----
  const refOf = (r: TopoResource): ObjRef => ({ group: r.group, kind: r.kind, namespace: r.namespace, name: r.name });
  const devRef = (d: TopoDevice): ObjRef => ({ group: "networking.metal.ironcore.dev", kind: "Device", namespace: d.namespace, name: d.name });
  const refText = (x: ObjRef) => `${x.kind} ${x.name}`;

  function changesTable(res: EditResult) {
    if (!res.changes.length) return h("p", { class: "muted small" }, "No change: the spec stays as it is.");
    return h("table", { class: "topo-table edit-changes" },
      h("tr", {}, h("th", {}, "Field"), h("th", {}, "Now"), h("th", {}, "After")),
      ...res.changes.map((c) => h("tr", {}, h("td", { class: "mono small" }, c.path),
        h("td", { class: "mono small old" }, c.old ?? "—"), h("td", { class: "mono small new" }, c.new ?? h("span", { class: "muted" }, "removed")))));
  }
  const filesNote = (r?: TopoResource) => r?.fromFiles
    ? h("p", { class: "small warn-box" }, "This object was applied with kubectl apply, so it is probably kept in files. The next apply of those files puts their version back; change the files too to keep this change.")
    : null;
  const pushNote = (dev?: string) => h("p", { class: "muted small" },
    dev ? `When applied, the operator pushes the change to ${nodeName(dev)}.` : "When applied, the operator acts on the objects that use it.");

  async function afterChange(text: string) {
    toast(text, "ok");
    await load();
  }

  // editSpec opens the spec as YAML. Apply is possible only after a dry run of
  // exactly the text in the editor succeeded; the update carries the
  // resourceVersion the editor started from.
  async function editSpec(ref: ObjRef, r?: TopoResource, dev?: string) {
    let cur: { spec: string; resourceVersion: string };
    try { cur = await opApi.objGet(ctx.options(), ref); } catch (e) { toast(errText(e), "err"); return; }
    const ta = h("textarea", { class: "code edit-yaml", spellcheck: "false", rows: 18 }) as HTMLTextAreaElement;
    ta.value = cur.spec;
    const out = h("div", { class: "edit-out" });
    let checked = "";
    const body = h("div", {}, filesNote(r), pushNote(dev),
      h("p", { class: "muted small" }, "Edit the spec, then Dry run: the cluster validates it (the operator's webhooks included) and shows what would change, without storing anything. Apply is enabled once a dry run of this exact text passed."),
      ta, out);
    const applyBtn = () => body.closest(".modal")?.querySelector<HTMLButtonElement>('button[data-value="apply"]');
    const sync = () => { const b = applyBtn(); if (b) b.disabled = ta.value !== checked; };
    ta.addEventListener("input", sync);
    const shown = modal(`Edit ${refText(ref)}`, body, [{ label: "Dry run", value: "dry" }, { label: "Apply", value: "apply", primary: true }], {
      wide: true,
      keepOpen: async (v) => {
        clear(out);
        try {
          if (v === "dry") {
            const res = await opApi.objUpdate(ctx.options(), ref, cur.resourceVersion, ta.value, true);
            checked = ta.value;
            append(out, h("p", { class: "small ok" }, `Dry run passed: ${res.changes.length} change${res.changes.length === 1 ? "" : "s"}.`), changesTable(res));
            sync();
            return true;
          }
          if (ta.value !== checked) { append(out, h("p", { class: "small err" }, "Run a dry run of this text first.")); return true; }
          const res = await opApi.objUpdate(ctx.options(), ref, cur.resourceVersion, ta.value, false);
          cur.resourceVersion = res.resourceVersion ?? cur.resourceVersion;
          return false;
        } catch (e) {
          append(out, h("p", { class: "small err" }, errText(e)));
          checked = "";
          sync();
          return true;
        }
      },
    });
    sync(); // the dialog is in the document now: Apply starts disabled
    const done = await shown;
    if (done === "apply") await afterChange(`${refText(ref)} updated`);
  }

  // setField changes one spec field (admin state): the dry run runs as the
  // dialog opens, Apply sends the same patch.
  async function setField(ref: ObjRef, fields: Record<string, unknown>, title: string, danger: boolean, r?: TopoResource, dev?: string) {
    const out = h("div", { class: "edit-out" }, h("p", { class: "muted small" }, "Dry run…"));
    const body = h("div", {}, filesNote(r), pushNote(dev), out);
    let ok = false;
    opApi.objPatch(ctx.options(), ref, fields, true)
      .then((res) => { ok = true; clear(out); append(out, h("p", { class: "small ok" }, "Dry run passed."), changesTable(res)); })
      .catch((e) => { clear(out); append(out, h("p", { class: "small err" }, errText(e))); });
    const done = await modal(title, body, [{ label: "Apply", value: "apply", primary: !danger, danger }], {
      keepOpen: async () => {
        if (!ok) { append(out, h("p", { class: "small err" }, "The dry run hasn't passed.")); return true; }
        try { await opApi.objPatch(ctx.options(), ref, fields, false); return false; }
        catch (e) { append(out, h("p", { class: "small err" }, errText(e))); return true; }
      },
    });
    if (done === "apply") await afterChange(`${refText(ref)}: ${Object.entries(fields).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  }

  async function pause(ref: ObjRef, paused: boolean) {
    const body = h("div", {}, h("p", { class: "small" }, paused
      ? `The operator stops reconciling ${refText(ref)}: changes to it aren't pushed, and the device keeps what it has.`
      : `The operator reconciles ${refText(ref)} again and pushes its spec.`));
    const done = await modal(paused ? `Pause ${refText(ref)}` : `Resume ${refText(ref)}`, body, [{ label: paused ? "Pause" : "Resume", value: "go", primary: true }]);
    if (done !== "go") return;
    try { await opApi.objPause(ctx.options(), ref, paused); await afterChange(`${refText(ref)} ${paused ? "paused" : "resumed"}`); }
    catch (e) { toast(errText(e), "err"); }
  }

  async function remove(ref: ObjRef, r?: TopoResource, dev?: string) {
    const out = h("div", { class: "edit-out" }, h("p", { class: "muted small" }, "Dry run…"));
    const users = r?.refBy ?? [];
    const body = h("div", {},
      h("p", { class: "small" }, `Deletes ${refText(ref)} from the cluster. ${dev ? `The operator then removes its configuration from ${nodeName(dev)}.` : ""}`),
      users.length ? h("div", { class: "small warn-box" }, "Other objects refer to it and may stop working:", h("ul", {}, ...users.map((u) => h("li", {}, u.replace(/\/[^/]+\//, " "))))) : null,
      filesNote(r), out);
    let ok = false;
    opApi.objDelete(ctx.options(), ref, true)
      .then(() => { ok = true; clear(out); append(out, h("p", { class: "small ok" }, "Dry run passed: the cluster would delete it.")); })
      .catch((e) => { clear(out); append(out, h("p", { class: "small err" }, errText(e))); });
    const done = await modal(`Delete ${refText(ref)}`, body, [{ label: "Delete", value: "delete", danger: true }], {
      keepOpen: async () => {
        if (!ok) { append(out, h("p", { class: "small err" }, "The dry run hasn't passed.")); return true; }
        try { await opApi.objDelete(ctx.options(), ref, false); return false; }
        catch (e) { append(out, h("p", { class: "small err" }, errText(e))); return true; }
      },
    });
    if (done === "delete") { sel = dev ? { t: "device", id: dev } : { t: "cluster" }; await afterChange(`${refText(ref)} deleted`); }
  }

  // ----- comparison with the devices (read-only gNMI) -----
  const compared = new Map<string, Compared>(); // resource ID -> result
  const comparing = new Set<string>(); // Device IDs being compared
  // the kinds worth comparing: what a provider writes to the device
  const comparable = (r: TopoResource) => !["ipam", "fabric", "provider"].includes(r.category);
  const cmpOf = (id: string) => {
    const c = compared.get(id);
    if (!c) return undefined;
    const r = resById(id);
    return r && JSON.stringify(r.spec ?? {}) !== c.spec ? { ...c, verdict: "stale", detail: "the spec changed since it was compared; compare again" } : c;
  };
  const CMP_TEXT: Record<string, string> = {
    pass: "in sync: the device has what the object configures",
    fail: "drift: the device differs from what the object configures",
    unknown: "couldn't decide (see the reasons)",
    na: "not comparable: the provider's fixtures don't cover this kind",
    error: "couldn't compare",
    stale: "compared before the spec last changed",
  };
  const cmpTag = (c?: Compared) => c ? h("span", { class: "tag cmp-tag cmp-" + c.verdict, title: `${CMP_TEXT[c.verdict] ?? c.verdict}${c.detail ? "\n" + c.detail : ""}` },
    c.verdict === "pass" ? "in sync" : c.verdict === "fail" ? "drift" : c.verdict === "na" ? "n/a" : c.verdict) : null;

  function deviceCmp(d: TopoDevice) {
    const n = { pass: 0, fail: 0, other: 0 };
    for (const id of d.resources) {
      const c = cmpOf(id);
      if (!c || c.verdict === "na") continue;
      if (c.verdict === "pass") n.pass++; else if (c.verdict === "fail") n.fail++; else n.other++;
    }
    return n.pass + n.fail + n.other ? n : null;
  }

  async function compareDevices(ids: string[]) {
    const todo = ids.filter((id) => !comparing.has(id));
    if (!todo.length) return;
    for (const id of todo) comparing.add(id);
    draw(); renderSide();
    const one = async (id: string) => {
      const d = devById(id);
      if (!d) return;
      try {
        let sid: string;
        try { sid = await ctx.session(d.namespace, d.name); }
        catch (e) { toast(`${d.name}: ${errText(e)}`, "err"); return; }
        for (const rid of d.resources) {
          const r = resById(rid);
          if (!r || !comparable(r)) continue;
          const spec = JSON.stringify(r.spec ?? {});
          try {
            const v = await opApi.verify(ctx.options(), sid, r.kind, r.namespace, r.name);
            const ok = v.leaves.filter((l) => l.status === "ok").length;
            const checked = v.leaves.filter((l) => l.status !== "skipped").length;
            compared.set(rid, { verdict: v.verdict, detail: v.reasons.join("; "), ok, total: checked, leaves: v.leaves, spec, at: new Date() });
          } catch (e) {
            const code = e instanceof ApiError ? e.err.code : "";
            compared.set(rid, { verdict: code === "not_found" && /fixture/i.test(errText(e)) ? "na" : "error", detail: errText(e), ok: 0, total: 0, leaves: [], spec, at: new Date() });
          }
          renderSide();
        }
      } finally {
        comparing.delete(id);
        draw(); renderSide();
      }
    };
    // a few devices at a time; each device's objects one after another
    const queue = [...todo];
    await Promise.all(Array.from({ length: Math.min(3, queue.length) }, async () => { while (queue.length) await one(queue.shift()!); }));
  }

  function compareSection(d: TopoDevice) {
    const n = deviceCmp(d);
    const busy = comparing.has(d.id);
    const rows = d.resources.map((id) => [id, cmpOf(id)] as const).filter(([, c]) => c);
    return section("Compared with the device",
      h("div", { class: "row" },
        h("button", { class: "small", disabled: busy, title: "Read over gNMI what each object here configures and compare (read-only; connects to the device when needed)",
          onclick: () => compareDevices([d.id]) }, busy ? "Comparing…" : rows.length ? "Compare again" : "Compare with the device"),
        n ? h("span", { class: "small" }, h("span", { class: "cmp-tag tag cmp-pass" }, `${n.pass} in sync`), " ", n.fail ? h("span", { class: "cmp-tag tag cmp-fail" }, `${n.fail} drift`) : null, " ",
          n.other ? h("span", { class: "cmp-tag tag cmp-unknown" }, `${n.other} other`) : null) : null),
      rows.length ? h("table", { class: "topo-table" }, ...rows.map(([id, c]) => h("tr", {}, h("td", {}, goRes(id)), h("td", {}, cmpTag(c!)),
        h("td", { class: "muted small" }, c!.total ? `${c!.ok}/${c!.total} leaves` : "")))) : h("p", { class: "muted small" }, "Not compared yet. The comparison uses the fixtures of the network-operator checkout set in the cluster settings."));
  }

  function compareDetail(r: TopoResource) {
    const c = cmpOf(r.id);
    if (!c) return null;
    return section("Compared with the device",
      h("p", { class: "small" }, cmpTag(c), " ", isoTime(c.at), c.detail ? h("div", { class: "muted small" }, c.detail) : null),
      c.leaves.length ? h("table", { class: "topo-table" }, h("tr", {}, ...["Path", "Expected", "On the device", ""].map((x) => h("th", {}, x))),
        ...c.leaves.map((l) => h("tr", {}, h("td", { class: "mono small" }, l.path), h("td", { class: "mono small" }, short(l.expected)),
          h("td", { class: "mono small" + (l.status === "skipped" ? " muted" : "") }, short(l.actual)),
          h("td", {}, h("span", { class: "tag cmp-tag cmp-" + (l.status === "ok" ? "pass" : l.status === "skipped" ? "na" : l.status === "error" ? "unknown" : "fail"),
            title: l.status === "skipped" ? "Not compared: it depends on config this object doesn't set" : "" }, l.status))))) : null);
  }
  function compareOverview(g: TopoGraph) {
    let pass = 0, fail = 0, other = 0;
    const drifted: string[] = [];
    for (const r of g.resources) {
      const c = cmpOf(r.id);
      if (!c || c.verdict === "na") continue;
      if (c.verdict === "pass") pass++; else if (c.verdict === "fail") { fail++; drifted.push(r.id); } else other++;
    }
    const ready = g.devices.filter((d) => d.ready === "True");
    return section("Compared with the devices",
      h("p", { class: "muted small" }, "Reads over gNMI (read-only) what every object configures and compares it with the spec, using the fixtures of the network-operator checkout in the cluster settings."),
      h("div", { class: "row" }, h("button", { class: "small", disabled: comparing.size > 0, onclick: () => compareDevices(ready.map((d) => d.id)) },
        comparing.size ? `Comparing ${comparing.size} device${comparing.size === 1 ? "" : "s"}…` : `Compare all ${ready.length} ready devices`),
        pass + fail + other ? h("span", { class: "small" }, h("span", { class: "tag cmp-tag cmp-pass" }, `${pass} in sync`), " ",
          h("span", { class: "tag cmp-tag cmp-fail" }, `${fail} drift`), " ", other ? h("span", { class: "tag cmp-tag cmp-unknown" }, `${other} other`) : null) : null),
      drifted.length ? h("div", { class: "topo-list" }, ...drifted.map((id) => h("div", {}, goRes(id), " ", cmpTag(cmpOf(id))))) : null);
  }
  const short = (v: unknown) => v === undefined || v === null ? "—" : clip(typeof v === "string" ? v : JSON.stringify(v), 80);

  // controls for one object: what the operator lets you change on it
  function controlsFor(r: TopoResource) {
    const ref = refOf(r), dev = r.device;
    const admin = typeof r.spec?.adminState === "string" ? (r.spec.adminState as string) : "";
    return h("div", { class: "row topo-controls" },
      h("button", { class: "small", title: "Edit the spec as YAML, dry run, then apply", onclick: () => editSpec(ref, r, dev) }, "Edit spec…"),
      admin ? h("button", { class: "small" + (admin === "Up" ? " danger" : ""), title: "Change spec.adminState (dry run first)",
        onclick: () => setField(ref, { adminState: admin === "Up" ? "Down" : "Up" }, `${refText(ref)}: admin ${admin === "Up" ? "Down" : "Up"}`, admin === "Up", r, dev) },
        admin === "Up" ? "Admin down…" : "Admin up…") : null,
      h("button", { class: "small", title: r.paused ? "Let the operator reconcile it again" : "Stop the operator from reconciling it", onclick: () => pause(ref, !r.paused) }, r.paused ? "Resume…" : "Pause…"),
      h("button", { class: "small danger", title: "Delete it (dry run first)", onclick: () => remove(ref, r, dev) }, "Delete…"));
  }

  function resView(r: TopoResource): Child[] {
    const d = r.device ? devById(r.device) : undefined;
    return [
      h("h3", {}, `${r.kind} ${r.name}`, " ", readyTag(r.ready, r.reason), r.paused ? tag("paused", "tag-warn") : null),
      controlsFor(r),
      kv([["Group", r.group], ["Category", CAT_LABEL[r.category] ?? r.category], ["Namespace", r.namespace],
        ["Device", d ? goNode(d.id) : "—"], ["Attached via", r.via ? goRes(r.via) : ""],
        ["Owned by", !r.owner ? "" : r.owner.target ? goRes(r.owner.target) : h("span", {}, `${r.owner.kind ?? "?"} ${r.owner.name} `, tag("missing", "tag-warn"))],
        ["Not ready", r.ready !== "True" ? [r.reason, r.message].filter(Boolean).join(": ") : ""]]),
      d ? h("div", { class: "row" }, h("button", { class: "small", onclick: () => ctx.openDevice(d.namespace, d.name) }, "Open Device in Resources")) : null,
      r.refs?.length ? section("Refers to", h("table", { class: "topo-table" }, ...r.refs.map((x) => h("tr", {},
        h("td", { class: "mono small" }, x.field), h("td", {}, x.target && !x.target.includes(":") && x.kind !== "Device" ? goRes(x.target) : `${x.kind ?? "?"} ${x.name}`),
        h("td", {}, x.resolved ? "" : tag("missing", "tag-warn")))))) : null,
      r.refBy?.length ? section("Referenced by", h("div", { class: "topo-list" }, ...r.refBy.map((id) => h("div", {}, goRes(id))))) : null,
      compareDetail(r),
      section("Conditions", conds(r.conditions) ?? h("p", { class: "muted small" }, "None reported.")),
      h("details", { class: "topo-sec", open: true }, h("summary", {}, "Spec"), json(r.spec ?? {})),
      r.status ? h("details", { class: "topo-sec" }, h("summary", {}, "Status"), json(r.status)) : null,
      Object.keys(r.labels ?? {}).length || Object.keys(r.annotations ?? {}).length
        ? h("details", { class: "topo-sec" }, h("summary", {}, "Labels and annotations"), json({ labels: r.labels, annotations: r.annotations })) : null,
    ];
  }

  function renderChanges() {
    clear(changesBox);
    if (!recent.length) return;
    append(changesBox, h("h4", {}, "Recent changes"),
      h("div", { class: "topo-list small" }, ...recent.map((c) => h("div", { title: c.full }, h("span", { class: "muted" }, isoTime(c.time) + " "), c.text))));
  }

  return {
    el,
    refresh() { if (!graph) load(); else { draw(); schedule(); } },
    // another cluster profile: forget this cluster's graph, take that one's
    // saved view, and load it when shown
    profileChanged(): Promise<void> {
      gen++;
      inflight = null;
      clearTimeout(timer);
      // the old cluster's drawing goes at once
      clear(layer);
      canvas.hidden = true;
      empty.hidden = false;
      empty.textContent = "Loading…";
      graph = null; context = ""; sel = { t: "cluster" }; fingerprints = null; revision = ""; revNs = "";
      changed = new Map(); recent.length = 0; trace = null; pick = null; showPick(); fitted = false; openCrowds = new Set();
      groupKey.value = store.get("groupKey", ""); roleKey.value = store.get("roleKey", ROLE_KEY); bgwKey.value = store.get("bgwKey", "");
      layerSel.value = storedLayer();
      dirSel.value = store.get("dir", "lr");
      namespaces.clear();
      const ns = store.get("ns", "");
      if (ns) namespaces.add(ns);
      fillNamespaces();
      nsSel.value = ns;
      clear(vniSel);
      vniSel.append(h("option", { value: "" }, "all VNIs"));
      clear(keyList);
      status.textContent = "";
      clear(side);
      sideKey = "";
      return el.isConnected && !el.closest("[hidden]") ? load() : Promise.resolve();
    },
    // a Device picked in the cluster list: select it here too (when drawn)
    showDevice(namespace: string, name: string) {
      const d = graph?.devices.find((y) => y.namespace === namespace && y.name === name);
      if (!d || (sel.t === "device" && sel.id === d.id)) return;
      select({ t: "device", id: d.id }, true, true);
    },
  };
}

// portKey matches the server's PortKey: Ethernet1/3, eth1/3, ethernet-1/3 compare equal
function portKey(x: string) { x = x.trim().toLowerCase(); if (x.startsWith("ethernet")) x = "eth" + x.slice(8); return x.replace(/-/g, ""); }

function clip(t: string, n: number) { return t.length > n ? t.slice(0, Math.max(1, n - 1)) + "…" : t; }

// ----- platform and provider on a device card -----
// The tag (top right) and the bar along the top say what the device is (vendor
// and OS, from what it reports); the provider line says how the operator talks
// to it. One colour per platform (style.css, .plat-<key>).
const TAG_CH = 6.2, TAG_H = 15;
function tagW(pl: Platform) { return pl.label.length * TAG_CH + 12; }
function platTitle(pl: Platform) {
  if (!pl.vendor) return "Platform unknown: the Device reports no manufacturer yet and has no vendor label";
  if (pl.guessed) return `Vendor ${pl.vendor} from the Device's vendor label; the device reported nothing yet`;
  return pl.os ? `${pl.vendor} ${pl.os}, from the manufacturer and model the device reports` : `${pl.vendor}: model not in Canopy's platform table, OS unknown`;
}
function provText(d: TopoDevice) { return d.provider ? `provider: ${shortProvider(d.provider)}` : "provider: ?"; }
function provLine(d: TopoDevice, x: number, y: number) {
  return s("text", { class: "topo-sub topo-prov", x, y }, s("title", {}, d.provider ?? "no provider"), provText(d));
}
function platTag(g: SVGGElement, pl: Platform, p: { x: number; y: number; w: number }) {
  const w = tagW(pl), x = p.x + p.w - w - 8, y = p.y + 8;
  g.append(platBar(pl.key, p.x, p.y, p.w),
    s("g", { class: `topo-plat plat-${pl.key}` + (pl.guessed ? " guessed" : "") },
      s("title", {}, platTitle(pl)),
      s("rect", { x, y, width: w, height: TAG_H, rx: 3 }),
      s("text", { x: x + w / 2, y: y + 11, "text-anchor": "middle" }, pl.label)));
}
// a band along the card's top edge (card at cx, width cw), from x over w; its ends
// at the card's corners are rounded like the card
function platBar(key: string, x: number, y: number, w: number, cx = x, cw = w) {
  const l = Math.max(x, cx + 1), r = Math.min(x + w, cx + cw - 1), top = y + 1, bot = y + 6;
  const left = Math.abs(x - cx) < 0.5 ? `M${l} ${bot} Q${l} ${top} ${l + 5} ${top}` : `M${l} ${bot} V${top}`;
  const right = Math.abs(x + w - cx - cw) < 0.5 ? `H${r - 5} Q${r} ${top} ${r} ${bot}` : `H${r} V${bot}`;
  return s("path", { class: `topo-platbar plat-${key}`, d: `${left} ${right} Z` });
}
