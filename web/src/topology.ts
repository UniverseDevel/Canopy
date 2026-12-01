// Topology tab (network-operator workspace): the cluster's Devices drawn with
// their ports and the links between them, plus every other operator object
// placed on the device, port or link it configures. Click anything to see the
// resources responsible for it. Read-only: the data is the cluster's (Device
// status, Interface status and labels); no device is contacted.

import { EditResult, ObjRef, opApi, OpOptions, TopoDevice, TopoExternal, TopoGraph, TopoIface, TopoLink, TopoPort, TopoResource, TopoSegment, TopoSession } from "./api";
import { append, clear, h, modal, toast, type Child } from "./dom";
import { errText } from "./config";
import { help } from "./help";
import { stringify } from "./json";
import { shortProvider } from "./operator";

export interface TopoContext {
  options(): OpOptions;
  openDevice(namespace: string, name: string): void; // select it in the cluster list, show Resources
}

const store = {
  get(k: string, d = ""): string { try { return localStorage.getItem("canopy.topo." + k) ?? d; } catch { return d; } },
  set(k: string, v: string) { try { localStorage.setItem("canopy.topo." + k, v); } catch { /* unavailable */ } },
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

type Layer = "physical" | "routing" | "overlay";
type Sel = { t: "cluster" } | { t: "device"; id: string } | { t: "port"; dev: string; port: string } | { t: "link"; id: string }
  | { t: "ext"; id: string } | { t: "res"; id: string } | { t: "kind"; kind: string }
  | { t: "sess"; id: string } | { t: "seg"; id: string } | { t: "tun"; id: string };

// a VXLAN tunnel between two VTEPs, for every segment both take part in
interface Tunnel { id: string; a: string; b: string; vnis: number[]; state: string; kind: string }

// geometry
const PW = 38, PH = 16, PORT_W = 32, BOX_MIN = 170, BOX_H = 62, ROW_GAP = 120, COL_GAP = 90, GROUP_PAD = 24;

interface Placed { x: number; y: number; w: number; h: number }

export function topologyTab(ctx: TopoContext) {
  let graph: TopoGraph | null = null;
  let context = "";
  let sel: Sel = { t: "cluster" };
  let fingerprints: Map<string, string> | null = null;
  let changed = new Map<string, number>(); // element key -> time it changed
  const recent: { time: Date; text: string; key: string }[] = [];
  let loading = false;
  let timer = 0;
  let view = { x: 0, y: 0, k: 1 };
  let fitted = false;

  // ----- toolbar -----
  const groupKey = h("input", { class: "topo-key", placeholder: "label key", list: "topo-label-keys", value: store.get("groupKey", "") });
  const roleKey = h("input", { class: "topo-key", placeholder: "label key", list: "topo-label-keys", value: store.get("roleKey", "networking.metal.ironcore.dev/role") });
  const bgwKey = h("input", { class: "topo-key", placeholder: "label key", list: "topo-label-keys", value: store.get("bgwKey", "") });
  const keyList = h("datalist", { id: "topo-label-keys" });
  const unusedChk = h("input", { type: "checkbox", checked: store.get("unused") === "1" });
  const ipChk = h("input", { type: "checkbox", checked: store.get("ips", "1") === "1" });
  const liveChk = h("input", { type: "checkbox", checked: store.get("live", "1") === "1" });
  const layerSel = h("select", { title: "What to draw over the devices" },
    h("option", { value: "physical" }, "Physical"), h("option", { value: "routing" }, "Routing"), h("option", { value: "overlay" }, "Overlay"));
  layerSel.value = store.get("layer", "physical");
  const vniSel = h("select", { title: "Which overlay segment (VNI) to draw" }, h("option", { value: "" }, "all VNIs"));
  const vniLabel = h("label", { class: "small" }, "VNI ", vniSel);
  const layer_ = () => layerSel.value as Layer;
  layerSel.addEventListener("change", () => { store.set("layer", layerSel.value); draw(); renderSide(); });
  vniSel.addEventListener("change", () => { store.set("vni", vniSel.value); draw(); });
  const status = h("span", { class: "muted small" });
  for (const [el, k] of [[groupKey, "groupKey"], [roleKey, "roleKey"], [bgwKey, "bgwKey"]] as const) {
    el.addEventListener("change", () => { store.set(k, el.value.trim()); fitted = false; draw(); });
  }
  unusedChk.addEventListener("change", () => { store.set("unused", unusedChk.checked ? "1" : "0"); draw(); });
  ipChk.addEventListener("change", () => { store.set("ips", ipChk.checked ? "1" : "0"); draw(); });
  liveChk.addEventListener("change", () => { store.set("live", liveChk.checked ? "1" : "0"); schedule(); });

  const toolbar = h("div", { class: "row topo-toolbar" },
    h("label", { class: "small", title: "Physical: ports and cabling. Routing: BGP sessions and OSPF adjacencies. Overlay: VTEPs, VXLAN tunnels and the ports carrying each VNI." }, "Layer ", layerSel),
    vniLabel,
    h("label", { class: "small", title: "Device label that groups Devices into boxes (an AZ, site or pod). Empty: no groups." }, "Group by ", groupKey),
    h("label", { class: "small", title: "Device label with the role (spine, leaf, …): sets the rows, spines on top" }, "Role ", roleKey),
    h("label", { class: "small", title: "Device label marking border gateways (any value but \"false\")" }, "BGW ", bgwKey),
    keyList,
    h("label", { class: "check small", title: "Draw every port the device reports, not only the configured or linked ones" }, unusedChk, "All ports"),
    h("label", { class: "check small", title: "Show interface addresses next to the ports" }, ipChk, "IPs"),
    h("label", { class: "check small", title: "Reload every 10 seconds while this tab is open; changes are highlighted" }, liveChk, "Live"),
    h("button", { class: "small icon", title: "Reload now", onclick: () => load() }, "↻"),
    h("button", { class: "small", title: "Fit the drawing into the view", onclick: () => { fitted = false; fit(); } }, "Fit"),
    h("span", { class: "grow" }), status, help("topology"));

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
      case "routing":
        append(legend, h("span", { title: "BGP session, between the devices' session addresses" }, h("i", { class: "ss bgp" }), "BGP"),
          h("span", { title: "OSPF adjacency, over the physical link" }, h("i", { class: "ss ospf" }), "OSPF"),
          ...["up", "down", "missing", "partial", "unknown"].map((st) => h("span", { title: SESS_TEXT[st] }, h("i", { class: "ss st-" + st }), st)),
          h("span", { class: "muted", title: "RR: BGP route reflector. RP: holds a PIM rendezvous point address." }, "RR · RP on the device"));
        break;
      case "overlay":
        append(legend, h("span", { title: "VXLAN tunnel between two VTEPs that share a VNI" }, h("i", { class: "ss tun" }), "VXLAN tunnel"),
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
      h("span", { class: "grow" })),
    side, changesBox);

  const el = h("div", { class: "topology op-split" },
    h("div", { class: "topo-main" }, toolbar, h("div", { class: "topo-stage" }, canvas, empty), legend),
    aside);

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
    status.textContent = graph ? "Refreshing…" : "Loading…";
    try {
      const r = await opApi.topology(ctx.options());
      context = r.context;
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

  // ----- layout and drawing -----
  const label = (d: TopoDevice, key: string) => (key ? d.labels?.[key] ?? "" : "");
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
    // where externals go: after the first group a device they link to is in
    const extAfter = new Map<number, TopoExternal[]>();
    const extGroup = (e: TopoExternal) => {
      let best = groupNames.length - 1;
      for (const l of g.links) {
        const other = l.a.node === e.id ? l.b.node : l.b.node === e.id ? l.a.node : "";
        const d = g.devices.find((x) => x.id === other);
        if (d) best = Math.min(best, groupNames.indexOf(gk ? label(d, gk) || "(no " + gk.split("/").pop() + ")" : ""));
      }
      return best;
    };
    for (const e of g.externals) { const i = extGroup(e); (extAfter.get(i) ?? extAfter.set(i, []).get(i)!).push(e); }

    groupNames.forEach((gn, gi) => {
      const devs = groups.get(gn)!;
      const rows = new Map<number, TopoDevice[]>();
      for (const d of devs) { const r = roleRank(label(d, rk)); (rows.get(r) ?? rows.set(r, []).get(r)!).push(d); }
      const ranks = [...rows.keys()].sort((a, b) => a - b);
      const rowW = ranks.map((r) => rows.get(r)!.reduce((w, d) => w + boxW(d) + 30, -30));
      const gw = Math.max(...rowW) + GROUP_PAD * 2;
      ranks.forEach((r, ri) => {
        const ds = rows.get(r)!.sort((a, b) => a.name.localeCompare(b.name));
        let cx = x + GROUP_PAD + (gw - GROUP_PAD * 2 - rowW[ri]) / 2;
        for (const d of ds) {
          const w = boxW(d);
          pos.set(d.id, { x: cx, y: 40 + ri * (BOX_H + ROW_GAP), w, h: BOX_H });
          devGroup.set(d.id, gi);
          cx += w + 30;
        }
      });
      const gh = ranks.length * (BOX_H + ROW_GAP) - ROW_GAP + 70;
      groupBox.push({ name: gn, x, y: 0, w: gw, h: gh });
      x += gw + COL_GAP;
      const exts = extAfter.get(gi) ?? [];
      if (exts.length) {
        let ey = 40 + (BOX_H + ROW_GAP);
        for (const e of exts) {
          // level with the devices it connects to
          const ys = g.links.filter((l) => l.a.node === e.id || l.b.node === e.id)
            .map((l) => pos.get(l.a.node === e.id ? l.b.node : l.a.node)?.y).filter((v): v is number => v !== undefined);
          const y = ys.length ? Math.max(...ys) : ey;
          pos.set(e.id, { x, y, w: 150, h: BOX_H });
          ey = y + BOX_H + 30;
        }
        x += 150 + COL_GAP;
      }
    });
    // externals placed after the last group may still lack a level: fix y now that all devices are placed
    for (const e of g.externals) {
      const p = pos.get(e.id)!;
      const ys = g.links.filter((l) => l.a.node === e.id || l.b.node === e.id)
        .map((l) => pos.get(l.a.node === e.id ? l.b.node : l.a.node)?.y).filter((v): v is number => v !== undefined);
      if (ys.length) p.y = Math.max(...ys);
    }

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
      layer.append(s("rect", { class: "topo-group", x: gb.x, y: gb.y, width: gb.w, height: gb.h, rx: 10 }),
        s("text", { class: "topo-group-label", x: gb.x + 12, y: gb.y + 20 }, gb.name));
    }

    // devices
    for (const d of g.devices) {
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
      const p = pos.get(e.id)!;
      const gEl = s("g", { class: "topo-dev ext" + (isSel("ext", e.id) ? " sel" : "") + hlClass("nodes", e.id) });
      gEl.addEventListener("click", clicked(() => select({ t: "ext", id: e.id })));
      gEl.append(s("title", {}, `${e.name}: not a Device in this cluster${e.chassisId ? "\nchassis " + e.chassisId : ""}`),
        s("rect", { class: "topo-box ext", x: p.x, y: p.y, width: p.w, height: p.h, rx: 18 }),
        s("text", { class: "topo-name", x: p.x + 14, y: p.y + 26 }, clip(e.name, 20)),
        s("text", { class: "topo-sub", x: p.x + 14, y: p.y + 44 }, "not managed"));
      e.ports.forEach((pt, i) => portPos.set(e.id + "|" + pt, { x: p.x + 20 + (i % 4) * 34, y: p.y + p.h }));
      layer.append(gEl);
    }

    // links, under the devices; faint under the routing and overlay layers
    const linkLayer = s("g", { class: "topo-links" + (lay === "physical" ? "" : " faint") });
    const linkPath = new Map<string, string>();
    for (const l of g.links) {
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
    if (lay === "routing") drawRouting(g, pos, linkPath, over);
    if (lay === "overlay") drawOverlay(g, pos, over);
    layer.prepend(linkLayer, over);
    if (!fitted) fit();
  }

  // the third line of a device box: what the layer is about
  function subLine(d: TopoDevice, linked: Set<string>) {
    switch (layer_()) {
      case "routing": {
        const r = d.routing;
        if (!r) return "no routing objects";
        return [r.asn ? "AS " + r.asn : "", r.rr ? "RR" : "", r.rp?.length ? "RP" : "", r.ospf?.length ? "OSPF" : "", r.isis?.length ? "IS-IS" : "", r.pim ? "PIM" : "",
          r.routerId ? "id " + r.routerId : ""].filter(Boolean).join(" · ");
      }
      case "overlay": {
        const o = d.overlay;
        if (!o) return "no VTEP";
        const vnis = graph?.segments.filter((sg) => sg.members.some((m) => m.device === d.id)).map((sg) => sg.vni) ?? [];
        return [o.vtep ? "VTEP " + o.vtep : "", o.bgw ? `BGW site ${o.bgw.multisiteId ?? "?"}` : "", vnis.length ? "VNI " + vnis.join(",") : ""].filter(Boolean).join(" · ");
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

  function drawRouting(g: TopoGraph, pos: Map<string, Placed>, linkPath: Map<string, string>, into: SVGGElement) {
    // OSPF adjacencies run over their link
    for (const x of g.sessions.filter((y) => y.proto !== "bgp")) {
      const d = x.link ? linkPath.get(x.link) : undefined;
      if (!d) continue;
      into.append(sessEl(x, d));
    }
    const bgp = g.sessions.filter((y) => y.proto === "bgp");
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
    const ts = tunnels(g);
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
    const gEl = s("g", { class: "topo-port pt-" + st + (carrying.has(d.id + "|" + p.name) ? " carry" : "") + (isSel("port", d.id + "|" + p.name) ? " sel" : "") + hlClass("ports", d.id + "|" + p.name) + (isNew(key) ? " chg" : "") });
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
  function select(x: Sel, focus = false) {
    sel = x;
    draw();
    renderSide();
    if (focus) focusHL();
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
    }
    if (!side.childElementCount) append(side, ...overview(g));
    renderChanges();
    if (same) {
      for (const d of side.querySelectorAll("details")) {
        const o = opened.get(d.querySelector("summary")?.textContent ?? "");
        if (o !== undefined) d.open = o;
      }
      aside.scrollTop = scroll;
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
      ...routingSummary(g), ...overlaySummary(g),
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
      d.routing ? section("Routing", kv([["AS", d.routing.asn ? String(d.routing.asn) : ""], ["Router ID", d.routing.routerId ?? ""],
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
          h("div", { class: "topo-list" }, ...byCat.get(c)!.map((r) => h("div", {}, goRes(r.id), " ", readyTag(r.ready, r.reason), r.paused ? tag("paused", "tag-warn") : null)))))),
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

  function routingSummary(g: TopoGraph): Child[] {
    if (!g.sessions.length) return [];
    const count = (proto: string) => {
      const m = new Map<string, number>();
      for (const x of g.sessions) if (x.proto === proto) m.set(x.state, (m.get(x.state) ?? 0) + 1);
      return h("span", {}, ...[...m].map(([st, n]) => h("span", { class: "tag ss-tag st-" + st, title: SESS_TEXT[st] }, `${n} ${st}`)));
    };
    const bad = g.sessions.filter((x) => x.state !== "up");
    return [section("Routing",
      kv([["BGP sessions", count("bgp")], ["OSPF adjacencies", count("ospf")]]),
      bad.length ? h("div", {}, h("div", { class: "muted small" }, "Not up"), sessList(bad)) : h("p", { class: "muted small" }, "Every session is up."),
      layer_() !== "routing" ? h("button", { class: "small", onclick: () => { layerSel.value = "routing"; store.set("layer", "routing"); draw(); renderSide(); } }, "Show the routing layer") : null)];
  }

  function overlaySummary(g: TopoGraph): Child[] {
    if (!g.segments.length && !g.devices.some((d) => d.overlay)) return [];
    const vteps = g.devices.filter((d) => d.overlay?.vtep);
    const bgws = g.devices.filter((d) => d.overlay?.bgw);
    return [section("Overlay",
      kv([["VTEPs", vteps.map((d) => d.name).join(", ") || "none"], ["Border gateways", bgws.map((d) => d.name).join(", ")]]),
      segList(g.segments),
      layer_() !== "overlay" ? h("button", { class: "small", onclick: () => { layerSel.value = "overlay"; store.set("layer", "overlay"); draw(); renderSide(); } }, "Show the overlay layer") : null)];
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
  };
}

function clip(t: string, n: number) { return t.length > n ? t.slice(0, Math.max(1, n - 1)) + "…" : t; }
