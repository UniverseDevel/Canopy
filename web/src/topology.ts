// Topology tab (network-operator workspace): the cluster's Devices drawn with
// their ports and the links between them, plus every other operator object
// placed on the device, port or link it configures. Click anything to see the
// resources responsible for it. Read-only: the data is the cluster's (Device
// status, Interface status and labels); no device is contacted.

import { SCOPED_TOPO, scoped } from "./profile";
import { fileName, picture, png, save } from "./svgexport";
import { api, ApiError, EditResult, ObjRef, opApi, TraceEnd, TraceResult, OpOptions, TopoDevice, TopoExternal, TopoGraph, TopoIface, TopoLink, TopoPort, TopoResource, TopoSegment, TopoSession } from "./api";
import { append, clear, h, modal, toast, type Child } from "./dom";
import { errText } from "./config";
import { help } from "./help";
import { stringify } from "./json";
import { shortProvider } from "./operator";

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
const ROLE_ORDER = ["superspine", "spine", "border", "border-leaf", "borderleaf", "leaf", "access", "server", "host"];
const LINK_TEXT: Record<string, string> = {
  verified: "Verified: intended, and LLDP sees exactly this neighbor.",
  mismatch: "Mismatch: intended, but LLDP sees a different neighbor or port.",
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
  down: "Down: an end reports the session, but not established or full.",
  missing: "Missing: both ends' config intends it (OSPF on both ends of a link), neither reports it.",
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
const overlaySess = (x: { proto: string; info?: string[] }) => x.proto === "bgp" && !!x.info?.includes("L2VPN EVPN");
type Sel = { t: "cluster" } | { t: "device"; id: string } | { t: "port"; dev: string; port: string } | { t: "link"; id: string }
  | { t: "ext"; id: string } | { t: "res"; id: string } | { t: "kind"; kind: string }
  | { t: "sess"; id: string } | { t: "seg"; id: string } | { t: "tun"; id: string } | { t: "trace" };

// a VXLAN tunnel between two VTEPs, for every segment both take part in
interface Tunnel { id: string; a: string; b: string; vnis: number[]; state: string; kind: string }

// geometry
const PW = 38, PH = 16, PORT_W = 32, BOX_MIN = 170, BOX_H = 62, ROW_GAP = 120, COL_GAP = 90, GROUP_PAD = 24, HOST_GAP = 70;

interface Placed { x: number; y: number; w: number; h: number }

export function topologyTab(ctx: TopoContext) {
  let graph: TopoGraph | null = null;
  let context = "";
  let sel: Sel = { t: "cluster" };
  let fingerprints: Map<string, string> | null = null;
  let revision = "", revNs = ""; // the server's watch revision of the graph shown
  let changed = new Map<string, number>(); // element key -> time it changed
  const recent: { time: Date; text: string; key: string }[] = [];
  let loading = false;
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
  nsSel.addEventListener("change", () => { store.set("ns", nsSel.value); fingerprints = null; trace = null; fitted = false; load(); });
  function fillNamespaces() {
    const cur = nsSel.value;
    clear(nsSel);
    nsSel.append(h("option", { value: "" }, "all namespaces"), ...[...namespaces].sort().map((n) => h("option", { value: n }, n)));
    nsSel.value = cur;
  }
  // the trace bar: pick where a frame starts and ends, by host or by port
  const traceFrom = h("select", { title: "Where the frame starts: a host, or a port carrying a VNI" }) as HTMLSelectElement;
  const traceTo = h("select", { title: "Where it goes: a host or port on the same VNI" }) as HTMLSelectElement;
  const traceBar = h("div", { class: "row topo-tracebar", hidden: true },
    h("b", { class: "small" }, "Trace a frame"),
    h("label", { class: "small" }, "from ", traceFrom), h("label", { class: "small" }, "to ", traceTo),
    h("button", { class: "small primary", onclick: () => { const f = endOf(traceFrom.value), to = endOf(traceTo.value); if (f && to) runTrace(f.vni, f.end, to.end); } }, "Trace"),
    h("button", { class: "small", title: "Close the trace bar and remove the trace", onclick: () => { traceBar.hidden = true; trace = null; capture = null; select({ t: "cluster" }); } }, "✕"));
  traceFrom.addEventListener("change", () => fillTraceTo());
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
    h("label", { class: "check small", title: "Reload every 10 seconds while this tab is open; changes are highlighted" }, liveChk, "Live"),
    h("button", { class: "small icon", title: "Reload now", onclick: () => load() }, "↻"),
    h("button", { class: "small", title: "Fit the drawing into the view", onclick: () => { fitted = false; fit(); } }, "Fit"),
    h("button", { class: "small", title: "Collapse every group into one box (click a group's name to expand it)", onclick: () => { store.set("collapsed", JSON.stringify(graph ? [...new Set(graph.devices.map((d) => label(d, groupKey.value.trim())).filter(Boolean))] : [])); fitted = false; draw(); } }, "Collapse all"),
    h("button", { class: "small", title: "Expand every group", onclick: () => { store.set("collapsed", "[]"); fitted = false; draw(); } }, "Expand all"),
    h("span", { class: "grow" }),
    h("button", { class: "small", title: "Save the whole drawing as it is shown (layer, groups, selection) as an SVG file", onclick: () => exportAs("svg") }, "SVG"),
    h("button", { class: "small", title: "Save the whole drawing as it is shown as a PNG image (twice the screen size)", onclick: () => exportAs("png") }, "PNG"),
    sideBtn, help("topology"));

  // exportAs saves the whole drawing, not just the part in view
  async function exportAs(kind: "svg" | "png") {
    if (!graph || canvas.hidden || !layer.childNodes.length) { toast("Nothing drawn yet", "err"); return; }
    try {
      const bg = getComputedStyle(canvas.parentElement ?? canvas).backgroundColor || "#ffffff"; // the drawing area's, in the current theme
      const p = picture(svg, layer, bg);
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
    const ports = [
      h("span", { title: "Interface operationally up" }, h("i", { class: "pt pt-up" }), "up"),
      h("span", { title: "Interface operationally down" }, h("i", { class: "pt pt-down" }), "down"),
      h("span", { title: "Admin state Down" }, h("i", { class: "pt pt-admin" }), "admin down"),
      h("span", { title: "Configured by an Interface the operator couldn't apply or judge" }, h("i", { class: "pt pt-warn" }), "not ready"),
      h("span", { title: "Reported by the device, no Interface configures it" }, h("i", { class: "pt pt-free" }), "unconfigured")];
    switch (layer_()) {
      case "physical":
        append(legend, ...["verified", "mismatch", "missing", "unexpected", "unknown"].map((st) => h("span", { title: LINK_TEXT[st] }, h("i", { class: "lk lk-" + st }), st)), ...ports);
        break;
      case "underlay":
        append(legend, h("span", { title: "OSPF or IS-IS adjacency, over the physical link" }, h("i", { class: "ss ospf" }), "OSPF / IS-IS"),
          h("span", { title: "BGP session carrying IP unicast (not EVPN)" }, h("i", { class: "ss bgp" }), "BGP (IP)"),
          ...["up", "down", "missing", "partial", "unknown"].map((st) => h("span", { title: SESS_TEXT[st] }, h("i", { class: "ss st-" + st }), st)),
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

  function applyView() { layer.setAttribute("transform", `translate(${view.x},${view.y}) scale(${view.k})`); }

  // ----- data -----
  async function load() {
    if (loading) return;
    loading = true;
    if (!graph) status.textContent = "Loading…";
    status.classList.add("busy");
    try {
      // the server answers "unchanged" when its watch saw no change since our revision
      const r = await opApi.topology(ctx.options(), nsSel.value, graph && revNs === nsSel.value ? revision : "");
      revision = r.revision;
      revNs = nsSel.value;
      context = r.context;
      if (r.unchanged || !r.graph) {
        status.textContent = `${context} · ${new Date(r.time).toLocaleTimeString()}`;
        return;
      }
      for (const d of r.graph.devices) namespaces.add(d.namespace);
      for (const x of r.graph.resources) namespaces.add(x.namespace);
      fillNamespaces();
      diff(r.graph);
      graph = r.graph;
      status.textContent = `${context} · ${new Date(r.time).toLocaleTimeString()}`;
      fillKeys();
      draw();
      renderSide();
    } catch (e) {
      status.textContent = "";
      if (!graph) { empty.hidden = false; empty.textContent = errText(e); canvas.hidden = true; }
      else toast("Topology: " + errText(e), "err");
    } finally {
      loading = false;
      status.classList.remove("busy");
      schedule();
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

  function describe(key: string, g: TopoGraph): string {
    const [t, rest] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    if (t === "dev") return `Device ${rest}`;
    if (t === "port") { const [d, p] = rest.split("|"); return `${d.split("/")[1]} ${p}`; }
    if (t === "link") { const l = g.links.find((x) => x.id === rest); return l ? `link ${epText(l.a)} — ${epText(l.b)}${l.state ? ": " + l.state : ""}` : "link"; }
    if (t === "sess") { const x = g.sessions.find((y) => y.id === rest); return x ? `${x.proto.toUpperCase()} ${nodeName(x.a.node)} — ${nodeName(x.b.node)}: ${x.state}` : "session"; }
    if (t === "seg") return `VNI ${rest.replace("vni:", "")}`;
    return rest.replace(/\/[^/]+\//, " ");
  }

  function diff(next: TopoGraph) {
    const np = prints(next);
    if (fingerprints) {
      const now = Date.now();
      const prevGraph = graph!;
      for (const [k, v] of np) {
        const old = fingerprints.get(k);
        if (old === undefined) { changed.set(k, now); recent.unshift({ time: new Date(), text: "added " + describe(k, next), key: k }); }
        else if (old !== v) { changed.set(k, now); recent.unshift({ time: new Date(), text: "changed " + describe(k, next), key: k }); }
      }
      for (const k of fingerprints.keys()) {
        if (!np.has(k)) recent.unshift({ time: new Date(), text: "removed " + describe(k, prevGraph), key: k });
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
  // node ID -> collapsed group it is hidden in (devices, and the hosts under them)
  let hiddenIn = new Map<string, string>();

  // ----- layout and drawing -----
  const label = (d: TopoDevice, key: string) => (key ? d.labels?.[key] ?? "" : "");
  // a Device's role: its role label, else a role word in its name
  // ("az1-spine02", "bl-leaf1"), else ""
  const roleOf = (d: TopoDevice) => {
    const r = label(d, roleKey.value.trim()).toLowerCase();
    if (r && ROLE_ORDER.includes(r)) return r;
    const words = d.name.toLowerCase().split(/[^a-z]+/);
    if (words.some((w) => w === "superspine" || w === "ss")) return "superspine";
    for (const role of ROLE_ORDER) if (words.includes(role)) return role;
    return r;
  };
  const roleRank = (r: string) => { const i = ROLE_ORDER.indexOf(r.toLowerCase()); return i >= 0 ? i : r ? 50 : 60; };
  const isBgw = (d: TopoDevice) => { if (d.overlay?.bgw) return true; const v = label(d, bgwKey.value.trim()); return !!v && v !== "false"; };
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
    hl = computeHL();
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

    const linkedPorts = new Set<string>();
    for (const l of g.links) { linkedPorts.add(l.a.node + "|" + l.a.port); linkedPorts.add(l.b.node + "|" + l.b.port); }

    // groups -> rows -> devices
    const gk = groupKey.value.trim(), rk = roleKey.value.trim();
    const groups = new Map<string, TopoDevice[]>();
    for (const d of g.devices) {
      const k = gk ? label(d, gk) || "(no " + gk.split("/").pop() + ")" : "";
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(d);
    }
    const groupNames = [...groups.keys()].sort((a, b) => (a.startsWith("(no ") ? 1 : 0) - (b.startsWith("(no ") ? 1 : 0) || a.localeCompare(b));
    // ports sit further apart when their addresses are shown under them
    const pw = ipChk.checked ? 100 : PW;
    const boxW = (d: TopoDevice) => {
      const n = d.ports.filter((p) => shown(p, linkedPorts, d)).length;
      return Math.max(BOX_MIN, n * pw + 20);
    };
    const pos = new Map<string, Placed>();
    const groupBox: { name: string; x: number; y: number; w: number; h: number }[] = [];
    const devGroup = new Map<string, number>();
    let x = 0;
    // Tiers, shared by every group so a row means the same everywhere:
    // super spines (and unmanaged boxes joining sites or spines, a DCI router),
    // spines, leaves and border gateways, other roles, hosts.
    const tierOf = (d: TopoDevice) => {
      const r = roleOf(d);
      if (r === "superspine" || r === "super-spine") return 0;
      if (r === "spine") return 1;
      if (r === "server" || r === "host") return 4;
      const rank = roleRank(r);
      return rank < 50 || isBgw(d) ? 2 : 3;
    };
    const groupOf = (d: TopoDevice) => (gk ? label(d, gk) || "(no " + gk.split("/").pop() + ")" : "");
    const devById = new Map(g.devices.map((d) => [d.id, d]));
    const peersOf = (id: string) => [...new Set(g.links.filter((l) => l.a.node === id || l.b.node === id).map((l) => (l.a.node === id ? l.b.node : l.a.node)))];
    // A neighbor linked only to leaves of one group (a host, single or
    // dual-homed) sits under them; one linked to leaves or border gateways of
    // several groups (a DCI router) sits between those groups, level with
    // them; others (a core above the spines) go in the top tier.
    const hostOf = new Map<string, string[]>();
    const betweenAfter = new Map<number, TopoExternal[]>();
    const between = new Set<string>();
    for (const e of g.externals) {
      const ds = peersOf(e.id).map((id) => devById.get(id));
      if (!ds.length || !ds.every((d) => d && tierOf(d) >= 2)) continue;
      const gs = [...new Set(ds.map((d) => groupNames.indexOf(groupOf(d!))))].sort((a, b) => a - b);
      if (gs.length === 1) { hostOf.set(e.id, ds.map((d) => d!.id)); continue; }
      between.add(e.id);
      (betweenAfter.get(gs[0]) ?? betweenAfter.set(gs[0], []).get(gs[0])!).push(e);
    }
    const used = new Set<number>(g.devices.map(tierOf));
    if (g.externals.some((e) => !hostOf.has(e.id) && !between.has(e.id))) used.add(0);
    if (between.size) used.add(2);
    if (hostOf.size) used.add(4);
    const tiers = [...used].sort((a, b) => a - b);
    const tierY = (t: number) => 40 + tiers.indexOf(t) * (BOX_H + ROW_GAP);

    // the boxes joining this group to a later one, in the gap after it
    const placeBetween = (gi: number) => {
      const es = (betweenAfter.get(gi) ?? []).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of es) { pos.set(e.id, { x, y: tierY(2), w: 150, h: BOX_H }); x += 150 + 30; }
      if (es.length) x += COL_GAP - 30;
    };
    const collapsed = gk ? collapsedSet() : new Set<string>();
    hiddenIn = new Map();
    groupNames.forEach((gn, gi) => {
      const devs = groups.get(gn)!;
      const hostsHere = [...hostOf].filter(([, ds]) => ds.some((d) => devs.some((x) => x.id === d))).map(([e]) => e);
      if (collapsed.has(gn)) {
        const t = Math.min(...devs.map(tierOf));
        const box = { x: x + GROUP_PAD, y: tierY(t), w: 230, h: BOX_H };
        pos.set("grp:" + gn, box);
        for (const d of devs) { pos.set(d.id, box); devGroup.set(d.id, gi); hiddenIn.set(d.id, gn); }
        for (const e of hostsHere) { pos.set(e, box); hiddenIn.set(e, gn); }
        groupBox.push({ name: gn, x, y: box.y - 40, w: box.w + GROUP_PAD * 2, h: BOX_H + 70 });
        x += box.w + GROUP_PAD * 2 + COL_GAP;
        placeBetween(gi);
        return;
      }
      const rows = new Map<number, TopoDevice[]>();
      for (const d of devs) { const t = tierOf(d); (rows.get(t) ?? rows.set(t, []).get(t)!).push(d); }
      const ts = [...rows.keys()].sort((a, b) => a - b);
      const rowW = ts.map((t) => rows.get(t)!.reduce((w, d) => w + boxW(d) + 30, -30));
      // hosts under their leaves: the group is at least as wide as they are
      const hostW = hostsHere.length * 146 - 16;
      const gw = Math.max(...rowW, hostW) + GROUP_PAD * 2;
      ts.forEach((t, ti) => {
        const ds = rows.get(t)!.sort((a, b) => a.name.localeCompare(b.name));
        let cx = x + GROUP_PAD + (gw - GROUP_PAD * 2 - rowW[ti]) / 2;
        for (const d of ds) {
          const w = boxW(d);
          pos.set(d.id, { x: cx, y: tierY(t), w, h: BOX_H });
          devGroup.set(d.id, gi);
          cx += w + 30;
        }
      });
      const top = tierY(ts[0]) - 40;
      const bottom = (hostsHere.length ? tierY(4) : tierY(ts[ts.length - 1])) + BOX_H + 30;
      groupBox.push({ name: gn, x, y: top, w: gw, h: bottom - top });
      x += gw + COL_GAP;
      placeBetween(gi);
    });
    // hosts in the host tier, under the leaves they hang off, side by side
    // when several share them
    const under = new Map<string, TopoExternal[]>();
    for (const e of g.externals) { const ds = hostOf.get(e.id); if (ds) { const k = [...ds].sort().join(","); (under.get(k) ?? under.set(k, []).get(k)!).push(e); } }
    const hostRow: Placed[] = [];
    for (const [k, es] of under) {
      const ps = k.split(",").map((d) => pos.get(d)!).filter(Boolean);
      if (!ps.length || es.every((e) => hiddenIn.has(e.id))) continue;
      const cx = ps.reduce((s, p) => s + p.x + p.w / 2, 0) / ps.length;
      const w = 130, gap = 16, span = es.length * w + (es.length - 1) * gap;
      es.sort((a, b) => a.name.localeCompare(b.name)).forEach((e, i) => {
        const p = { x: cx - span / 2 + i * (w + gap), y: tierY(4), w, h: BOX_H };
        pos.set(e.id, p);
        hostRow.push(p);
      });
    }
    // the top tier: centred over what each box links to, pushed apart when
    // two would overlap
    const topRow: { e: TopoExternal; cx: number }[] = [];
    for (const e of g.externals) {
      if (hostOf.has(e.id) || between.has(e.id)) continue;
      const ps = peersOf(e.id).map((id) => pos.get(id)).filter((p): p is Placed => !!p);
      topRow.push({ e, cx: ps.length ? ps.reduce((s, p) => s + p.x + p.w / 2, 0) / ps.length : x + 75 });
    }
    const placeRow = (items: { x: number; w: number }[], gap: number) => {
      items.sort((a, b) => a.x - b.x);
      for (let i = 1; i < items.length; i++) items[i].x = Math.max(items[i].x, items[i - 1].x + items[i - 1].w + gap);
    };
    const tops = topRow.map(({ e, cx }) => { const p = { x: cx - 75, y: tierY(0), w: 150, h: BOX_H }; pos.set(e.id, p); return p; });
    // super spine Devices share the row: keep the unmanaged boxes off them
    const superDevs = g.devices.filter((d) => tierOf(d) === 0 && !hiddenIn.has(d.id)).map((d) => pos.get(d.id)!);
    placeRow(tops, 30);
    for (const p of tops) for (const q of superDevs) if (p.x < q.x + q.w + 30 && q.x < p.x + p.w + 30) p.x = q.x + q.w + 30;
    placeRow(hostRow, 16);


    // which edge each linked port sits on: towards its peer
    const portEdge = new Map<string, "top" | "bottom">();
    for (const l of g.links) {
      for (const [me, other] of [[l.a, l.b], [l.b, l.a]] as const) {
        const a = pos.get(me.node), b = pos.get(other.node);
        if (a && b) portEdge.set(me.node + "|" + me.port, b.y + 1 < a.y ? "top" : "bottom");
      }
    }
    const portPos = new Map<string, { x: number; y: number }>();

    // group frames
    for (const gb of groupBox) {
      if (!gk) continue;
      const closed = collapsed.has(gb.name);
      const label = s("text", { class: "topo-group-label toggle", x: gb.x + 12, y: gb.y + 20 }, s("title", {}, closed ? "Expand this group" : "Collapse this group into one box"), `${closed ? "▸" : "▾"} ${gb.name}`);
      label.addEventListener("click", clicked(() => toggleGroup(gb.name)));
      layer.append(s("rect", { class: "topo-group", x: gb.x, y: gb.y, width: gb.w, height: gb.h, rx: 10 }), label);
      if (closed) {
        const devs = groups.get(gb.name) ?? [];
        const ready = devs.filter((d) => d.ready === "True").length;
        const p = pos.get("grp:" + gb.name)!;
        const drift = devs.reduce((n, d) => n + (deviceCmp(d)?.fail ?? 0), 0);
        const node = s("g", { class: "topo-dev topo-gnode" + (devs.some((d) => hl?.nodes.has(d.id)) ? " hl" : "") + (ready < devs.length ? " notready" : "") },
          s("title", {}, `${gb.name}: ${devs.map((d) => d.name).join(", ")}\nClick to expand`),
          s("rect", { class: "topo-box", x: p.x, y: p.y, width: p.w, height: p.h, rx: 6 }),
          s("text", { class: "topo-name", x: p.x + 12, y: p.y + 24 }, `▸ ${gb.name}`),
          s("text", { class: "topo-sub", x: p.x + 12, y: p.y + 44 }, `${devs.length} devices · ${ready} ready${drift ? ` · ${drift} drift` : ""}`));
        node.addEventListener("click", clicked(() => toggleGroup(gb.name)));
        layer.append(node);
      }
    }

    // devices
    for (const d of g.devices) {
      if (hiddenIn.has(d.id)) continue;
      const p = pos.get(d.id)!;
      const gEl = s("g", { class: "topo-dev" + (isSel("device", d.id) ? " sel" : "") + hlClass("nodes", d.id) + (isNew("dev:" + d.id) ? " chg" : "") + (d.ready === "True" ? "" : " notready") });
      gEl.addEventListener("click", clicked(() => select({ t: "device", id: d.id })));
      const title = s("title", {}, `${d.name}\n${[d.manufacturer, d.model].filter(Boolean).join(" ")} ${d.firmware ?? ""}\nReady: ${d.ready}${d.paused ? " (paused)" : ""}`);
      const bgw = isBgw(d);
      gEl.append(title,
        s("rect", { class: "topo-box" + (bgw ? " bgw" : ""), x: p.x, y: p.y, width: p.w, height: p.h, rx: 6 }),
        s("circle", { class: "topo-ready " + (d.ready === "True" ? "ok" : d.ready === "False" ? "err" : "unk"), cx: p.x + 12, cy: p.y + 18, r: 4 }),
        s("text", { class: "topo-name", x: p.x + 22, y: p.y + 22 }, d.name + (d.paused ? " ⏸" : "")),
        s("text", { class: "topo-sub", x: p.x + 12, y: p.y + 38 }, [bgw ? "BGW" : label(d, rk), d.model || shortProvider(d.provider ?? "")].filter(Boolean).join(" · ")),
        s("text", { class: "topo-sub" + (lay === "physical" ? "" : " layer-sub"), x: p.x + 12, y: p.y + 52 }, clip(subLine(d, linkedPorts), Math.floor((p.w - 20) / 6))));
      // comparison with the device: a summary in the box's corner
      const cmp = deviceCmp(d);
      if (comparing.has(d.id)) gEl.append(s("text", { class: "topo-cmp busy", x: p.x + p.w - 8, y: p.y + 18, "text-anchor": "end" }, "comparing…"));
      else if (cmp) gEl.append(s("text", { class: "topo-cmp" + (cmp.fail ? " fail" : " pass"), x: p.x + p.w - 8, y: p.y + 18, "text-anchor": "end" },
        s("title", {}, `Compared with the device: ${cmp.pass} in sync, ${cmp.fail} drift, ${cmp.other} other`), cmp.fail ? `✗ ${cmp.fail} drift` : `✓ ${cmp.pass}`));
      // ports, split by edge
      const ports = d.ports.filter((pt) => shown(pt, linkedPorts, d));
      const top = ports.filter((pt) => portEdge.get(d.id + "|" + pt.name) === "top");
      const bottom = ports.filter((pt) => portEdge.get(d.id + "|" + pt.name) !== "top");
      for (const [list, edge] of [[top, "top"], [bottom, "bottom"]] as const) {
        const span = list.length * pw;
        let px = p.x + (p.w - span) / 2 + (pw - PORT_W) / 2;
        for (const pt of list) {
          const py = edge === "top" ? p.y - PH / 2 : p.y + p.h - PH / 2;
          portPos.set(d.id + "|" + pt.name, { x: px + PORT_W / 2, y: edge === "top" ? py : py + PH });
          gEl.append(portEl(d, pt, px, py, edge));
          px += pw;
        }
      }
      layer.append(gEl);
    }

    // externals
    for (const e of g.externals) {
      if (hiddenIn.has(e.id)) continue;
      const p = pos.get(e.id)!;
      const gEl = s("g", { class: "topo-dev ext" + (isSel("ext", e.id) ? " sel" : "") + hlClass("nodes", e.id) });
      gEl.addEventListener("click", clicked(() => select({ t: "ext", id: e.id })));
      gEl.append(s("title", {}, `${e.name}: not a Device in this cluster${e.chassisId ? "\nchassis " + e.chassisId : ""}`),
        s("rect", { class: "topo-box ext", x: p.x, y: p.y, width: p.w, height: p.h, rx: 18 }),
        s("text", { class: "topo-name", x: p.x + 14, y: p.y + 26 }, clip(e.name, 20)),
        s("text", { class: "topo-sub", x: p.x + 14, y: p.y + 44 }, "not managed"));
      const peerAbove = hostOf.has(e.id);
      e.ports.forEach((pt, i) => portPos.set(e.id + "|" + pt, { x: p.x + 20 + (i % 4) * 34, y: peerAbove ? p.y : p.y + p.h }));
      layer.append(gEl);
    }

    // links, under the devices; faint under the routing and overlay layers
    const linkLayer = s("g", { class: "topo-links" + (lay === "physical" ? "" : " faint") });
    const linkPath = new Map<string, string>();
    for (const l of g.links) {
      if (inside(l.a.node, l.b.node)) continue;
      const a = endPoint(l.a, pos, portPos), b = endPoint(l.b, pos, portPos);
      if (!a || !b) continue;
      const dy = Math.max(40, Math.abs(b.y - a.y) / 2);
      const ay = a.top ? -1 : 1, by = b.top ? -1 : 1;
      const d = `M${a.x},${a.y} C${a.x},${a.y + ay * dy} ${b.x},${b.y + by * dy} ${b.x},${b.y}`;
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

  // arcs between device boxes: each end gets its own slot along the box edge,
  // so several sessions from one device don't start at one point
  function arcs<T extends { id: string; a: string; b: string }>(items: T[], pos: Map<string, Placed>) {
    const ends = new Map<string, { key: string; other: number }[]>();
    for (const it of items) {
      const pa = pos.get(it.a), pb = pos.get(it.b);
      if (!pa || !pb) continue;
      (ends.get(it.a) ?? ends.set(it.a, []).get(it.a)!).push({ key: it.id, other: pb.x + pb.w / 2 });
      (ends.get(it.b) ?? ends.set(it.b, []).get(it.b)!).push({ key: it.id, other: pa.x + pa.w / 2 });
    }
    const slot = (node: string, key: string) => {
      const es = ends.get(node)!.sort((x, y) => x.other - y.other);
      const i = es.findIndex((e) => e.key === key), p = pos.get(node)!;
      return p.x + p.w * (0.15 + 0.7 * (i + 0.5) / es.length);
    };
    const out = new Map<string, string>();
    for (const it of items) {
      const pa = pos.get(it.a), pb = pos.get(it.b);
      if (!pa || !pb) continue;
      const xa = slot(it.a, it.id), xb = slot(it.b, it.id);
      if (Math.abs(pa.y - pb.y) < 1) {
        // same row: over the top
        const lift = 70 + Math.abs(xa - xb) * 0.15;
        out.set(it.id, `M${xa},${pa.y} C${xa},${pa.y - lift} ${xb},${pb.y - lift} ${xb},${pb.y}`);
      } else {
        const [hi, lo, xh, xl] = pa.y < pb.y ? [pa, pb, xa, xb] : [pb, pa, xb, xa];
        const y1 = hi.y + hi.h, y2 = lo.y, dy = (y2 - y1) / 2;
        out.set(it.id, `M${xh},${y1} C${xh},${y1 + dy} ${xl},${y2 - dy} ${xl},${y2}`);
      }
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
    const paths = arcs(bgp.map((x) => ({ id: x.id, a: x.a.node, b: x.b.node })), pos);
    for (const x of bgp) { const d = paths.get(x.id); if (d) into.append(sessEl(x, d)); }
  }

  function sessEl(x: TopoSession, d: string) {
    const gEl = s("g", { class: `topo-sess ${x.proto} st-${x.state}` + (isSel("sess", x.id) ? " sel" : "") + hlClass("sess", x.id) + (isNew("sess:" + x.id) ? " chg" : "") });
    gEl.addEventListener("click", clicked(() => select({ t: "sess", id: x.id })));
    gEl.append(s("title", {}, `${x.proto.toUpperCase()} ${sessEnd(x.a)} — ${sessEnd(x.b)}\n${SESS_TEXT[x.state] ?? x.state}${x.info?.length ? "\n" + x.info.join(", ") : ""}${x.detail ? "\n" + x.detail : ""}`),
      s("path", { class: "hit", d }), s("path", { class: "line", d }));
    return gEl;
  }

  function drawOverlay(g: TopoGraph, pos: Map<string, Placed>, into: SVGGElement) {
    // the control plane: EVPN sessions, under the tunnels
    drawBGP(g.sessions.filter(overlaySess), pos, into);
    const ts = tunnels(g).filter((t) => !inside(t.a, t.b));
    const paths = arcs(ts, pos);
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

  function portEl(d: TopoDevice, p: TopoPort, x: number, y: number, edge: "top" | "bottom") {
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
    if (ip) gEl.append(s("text", { class: "topo-ip", x: x + PORT_W / 2, y: y + (edge === "top" ? -5 : PH + 11), "text-anchor": "middle" }, ip));
    return gEl;
  }

  function portTitle(p: TopoPort) {
    const f = p.iface;
    if (!f) return `${p.name}\nno Interface configures this port${p.type ? "\n" + p.type : ""}`;
    return [`${p.name} (${f.name})`, f.description, `admin ${f.adminState || "?"}, oper ${f.operational === "True" ? "up" : f.operational === "False" ? "down" : "unknown"}`,
      ...(f.ipv4 ?? []), f.ready !== "True" && f.reason ? `not ready: ${f.reason}` : ""].filter(Boolean).join("\n");
  }

  function endPoint(e: { node: string; port: string }, pos: Map<string, Placed>, portPos: Map<string, { x: number; y: number }>) {
    const pp = portPos.get(e.node + "|" + e.port);
    const box = pos.get(e.node);
    if (!box) return null;
    if (pp) return { x: pp.x, y: pp.y, top: pp.y <= box.y };
    return { x: box.x + box.w / 2, y: box.y + box.h, top: false };
  }

  function fit() {
    if (!graph || canvas.hidden) return;
    const bb = layer.getBBox();
    const r = svg.getBoundingClientRect();
    if (!bb.width || !r.width) return;
    const k = Math.min(1.2, Math.max(0.15, Math.min((r.width - 40) / bb.width, (r.height - 40) / bb.height)));
    view = { k, x: (r.width - bb.width * k) / 2 - bb.x * k, y: (r.height - bb.height * k) / 2 - bb.y * k };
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
    const used = d.ports.filter((p) => p.iface || linksOf(d.id, p.name).length);
    const byCat = new Map<string, TopoResource[]>();
    for (const id of d.resources) { const r = resById(id); if (r) (byCat.get(r.category) ?? byCat.set(r.category, []).get(r.category)!).push(r); }
    return [
      h("h3", {}, d.name, " ", readyTag(d.ready), d.paused ? tag("paused", "tag-warn") : null, isBgw(d) ? tag("BGW") : null),
      h("div", { class: "row topo-controls" }, h("button", { class: "small", title: "Select this Device in the cluster list and show its Resources tab (Verify against the device is there)", onclick: () => ctx.openDevice(d.namespace, d.name) }, "Open in Resources"),
        h("button", { class: "small", title: "Edit the Device's spec as YAML, dry run, then apply", onclick: () => editSpec(devRef(d), undefined, d.id) }, "Edit spec…"),
        h("button", { class: "small", title: d.paused ? "Let the operator reconcile the Device again" : "Stop the operator from reconciling the Device and everything on it", onclick: () => pause(devRef(d), !d.paused) }, d.paused ? "Resume…" : "Pause…")),
      kv([["Namespace", d.namespace], ["Hostname", d.hostname ?? ""], ["Model", [d.manufacturer, d.model].filter(Boolean).join(" ")], ["Firmware", d.firmware ?? ""],
        ["Serial", d.serial ?? ""], ["Provider", d.provider ? shortProvider(d.provider) : ""], ["Address", d.address ?? ""], ["Phase", d.phase ?? ""],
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
      other ? `${x.proto.toUpperCase()} → ${sessEnd(other)}` : `${x.proto.toUpperCase()} ${sessEnd(x.a)} — ${sessEnd(x.b)}`);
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
      h("h3", {}, x.proto === "bgp" ? "BGP session " : "OSPF adjacency ", sessTag(x)),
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
  interface TraceEndOpt { key: string; vni: number; end: TraceEnd; label: string }
  function traceEndOpts(): TraceEndOpt[] {
    if (!graph) return [];
    const out: TraceEndOpt[] = [];
    for (const sg of graph.segments) for (const m of sg.members) for (const port of m.ports ?? []) {
      const host = linksOf(m.device, port).map((l) => (l.a.node === m.device ? l.b : l.a)).find((e) => e.node.startsWith("ext:"));
      const where = `${nodeName(m.device)} ${port}`;
      out.push({ key: `${sg.vni}|${m.device}|${port}`, vni: sg.vni, end: { node: m.device, port },
        label: (host ? `${nodeName(host.node)} (${where})` : where) + (graph.segments.length > 1 ? ` · VNI ${sg.vni}` : "") });
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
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
    const pick = from ? opts.find((o) => o.end.node === from.node && o.end.port === from.port) : undefined;
    if (pick) traceFrom.value = pick.key;
    fillTraceTo();
    traceBar.hidden = false;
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
        onclick: () => { traceBranch = i; draw(); renderSide(); } }, h("span", { class: "swatch", style: `background:${TRACE_COLORS[i % TRACE_COLORS.length]}` }),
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
  const TRACE_COLORS = ["#e0a400", "#3b7dd8", "#8e5bd0", "#2f9e6e", "#c0612b", "#d9534f"];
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
      const color = TRACE_COLORS[i % TRACE_COLORS.length];
      const chosen = i === traceBranch;
      const el = s("path", { class: "trace-path" + (chosen ? " sel" : ""), d, style: `stroke:${color}` },
        s("title", {}, `Path ${i + 1}: via ${t.paths[i].filter((x) => x.role === "spine (transit)" || x.role === "border gateway").map((x) => nodeName(x.node)).join(", ") || "direct"}`));
      el.addEventListener("click", clicked(() => { traceBranch = i; draw(); renderSide(); }));
      into.append(el);
      const dot = s("circle", { class: "trace-dot", r: chosen ? 6 : 4.5, style: `fill:${color}` });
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
      h("p", { class: "small" }, cmpTag(c), " ", `${c.at.toLocaleTimeString()}`, c.detail ? h("div", { class: "muted small" }, c.detail) : null),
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
      h("div", { class: "topo-list small" }, ...recent.map((c) => h("div", {}, h("span", { class: "muted" }, c.time.toLocaleTimeString() + " "), c.text))));
  }

  return {
    el,
    refresh() { if (!graph) load(); else { draw(); schedule(); } },
    // another cluster profile: forget this cluster's graph, take that one's
    // saved view, and load it when shown
    profileChanged() {
      graph = null; context = ""; sel = { t: "cluster" }; fingerprints = null; revision = ""; revNs = "";
      changed = new Map(); recent.length = 0; trace = null; fitted = false;
      groupKey.value = store.get("groupKey", ""); roleKey.value = store.get("roleKey", ROLE_KEY); bgwKey.value = store.get("bgwKey", "");
      layerSel.value = storedLayer();
      namespaces.clear();
      const ns = store.get("ns", "");
      if (ns) namespaces.add(ns);
      fillNamespaces();
      nsSel.value = ns;
      clear(vniSel);
      vniSel.append(h("option", { value: "" }, "all VNIs"));
      clear(keyList);
      status.textContent = "";
      if (el.isConnected && !el.closest("[hidden]")) load();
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
