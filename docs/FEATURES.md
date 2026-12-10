# Canopy: features

**Canopy is one tool for network devices and the network-operator that configures them.**
It speaks gNMI to any vendor, loads the right YANG models by itself, and reads
network-operator clusters to draw, check and trace the fabric they build.

- One Go binary for macOS, Windows and Linux, with nothing else to install.
- Four ways to use it: a web UI, a CLI, a terminal UI and an MCP server for AI assistants.
- Read-first and safe by default: every change is previewed, confirmed and logged.

---

## Contents

1. [Why Canopy](#1-why-canopy)
2. [At a glance](#2-at-a-glance)
3. [Devices: connect anywhere](#3-devices-connect-anywhere)
4. [YANG models: the right ones, automatically](#4-yang-models-the-right-ones-automatically)
5. [Schema browser](#5-schema-browser)
6. [Reading data](#6-reading-data)
7. [gNMIc commands for every read](#7-gnmic-commands-for-every-read)
8. [Changing configuration, safely](#8-changing-configuration-safely)
9. [Snapshots and diffs](#9-snapshots-and-diffs)
10. [NetOp: network-operator clusters](#10-netop-network-operator-clusters)
11. [Topology: the fabric as a drawing](#11-topology-the-fabric-as-a-drawing)
12. [Path trace](#12-path-trace)
13. [Testing the operator](#13-testing-the-operator)
14. [AI assistants (MCP)](#14-ai-assistants-mcp)
15. [Automation and scripting](#15-automation-and-scripting)
16. [Security and safety](#16-security-and-safety)
17. [Suggested demo](#17-suggested-demo)
18. [Command cheat sheet](#18-command-cheat-sheet)

---

## 1. Why Canopy

| Problem today | With Canopy |
|---|---|
| Every vendor has its own YANG models, releases and quirks; finding the right model set for a device version takes time. | Canopy detects the platform and version on connect and downloads only the matching release. |
| Finding a path means grepping YANG files or guessing. | Search the schema, see types, defaults and descriptions, read live data on the spot. |
| gNMIc commands are long and easy to get wrong. | Every read in the UI shows the matching one-line gNMIc command (bash or PowerShell). |
| "Did the operator configure what the CR says?" needs manual checks on each device. | **Verify** reads exactly the leaves the operator writes and compares them with the resource. |
| A cluster's fabric exists only as YAML spread across CRs. | **Topology** draws devices, cabling, routing sessions and overlay segments, and flags what's wrong. |
| "Can host A reach host B on VNI X?" needs knowledge of every hop. | **Trace** shows every hop, where VXLAN wraps and unwraps, and all equal-cost paths, or why it can't get there. |
| Writing operator test fixtures by hand is slow. | Build them from snapshots and run them against the operator with a fake device. |

---

## 2. At a glance

| Area | What you get |
|---|---|
| **Interfaces** | Web UI (`canopy ui`), CLI, terminal UI (`canopy tui`), MCP server (`canopy mcp`) |
| **Protocols** | gNMI (Capabilities, Get, Set, Subscribe), NETCONF (model download), Kubernetes API, SSH jump hosts |
| **Vendors** | Nokia SR Linux and SR OS, Cisco NX-OS, IOS XR and IOS XE, Juniper Junos, Arista EOS, Huawei, any OpenConfig device |
| **Platforms** | macOS, Windows, Linux (WSL 2 included), one static binary, no CGo |
| **Workspaces (UI)** | **Devices**: plain gNMI. **NetOp**: network-operator clusters |
| **Safety** | Loopback-only UI with a token, previews before every change, read-only clusters, audit log |

---

## 3. Devices: connect anywhere

- **Direct or through SSH jump hosts.** A chain of hops like `ssh -J`, using your SSH
  agent, key files and `~/.ssh/config`. Unknown host keys must be accepted once.
- **TLS your way:** verified against a CA, skip-verify for labs, or plaintext.
- **Saved connections:** store a device once (address, TLS, user, jump hosts, favourite
  paths, tags) and use it by name in the UI and the CLI.
- **Passwords are never written to the connections file.** They are optional and
  opt-in, and stored in one of two places:
  - the OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service);
  - an AES-256-GCM encrypted file whose key stays in this computer's keychain, and that
    git always ignores.
- **Several devices at once:** each keeps its own paths, data and models. Connections
  live in the server, so a page reload keeps them.

---

## 4. YANG models: the right ones, automatically

- **Auto-detection on connect:** platform profiles recognize the device from its
  Capabilities, read its software version and pick the matching release.
- **Downloaded from GitHub on demand:** only the release you need, cached once. No clone
  of the large model repositories.

| Source | Versions |
|---|---|
| Nokia SR Linux | release tags (`v26.7.1`) |
| Nokia SR OS | release tags |
| Cisco NX-OS, IOS XR, IOS XE | release folders in YangModels/yang |
| Juniper Junos (incl. EVO), Huawei | releases, Git submodules followed to the pinned commit |
| Arista EOS | release folders |
| OpenConfig | release tags |

- **Models from the device itself:** NETCONF `get-schema` (RFC 6022) downloads what the
  device implements, for unpublished or custom releases. Read-only.
- **Model catalog:** search modules across releases ("which releases contain
  `openconfig-interfaces`, and at which revision?") without downloading them.
- **Model match report:** what the device advertises and what was loaded, side by side.
- **Cache management:** list sets and their size, remove one, and store files that
  several sets share only once (as hard links).
- **Open on GitHub:** jump from any schema node to its YANG source file and line, at
  the loaded release.
- **Extensible:** adding a platform is a YAML profile, not code.

---

## 5. Schema browser

- Every node the models define, whether or not the device has data for it.
- Search by name or path. Each node shows its details: type, enums, defaults,
  description and path.
- Markers for config (`rw`) and state (`ro`), and for **mandatory** nodes, with the
  reason.
- **Qualified paths:** shows the module name where it changes, so same-named nodes from
  IETF, OpenConfig and the vendor stay apart. OpenConfig paths get the `openconfig:`
  origin.
- **Marked only:** narrows a huge model down to your selection.
- **Instances:** lists the live entries of a list with their concrete paths.
- **Capabilities** tab: the device's gNMI version, encodings and models.

---

## 6. Reading data

- Mark nodes in the tree, or type paths with keys or `*` wildcards.
- **Get** with a data type (all, config, state, operational) and an encoding (picked
  automatically from Capabilities).
- **Mixed origins handled:** OpenConfig and native paths are sent as separate Gets and
  merged.
- **Views:** tree, JSON, YAML, or flat `path = value` lines.
- **Copy** the parts you ticked as JSON or YAML, ready for a config file or a Set.
- **Live data overlay:** values next to the schema nodes, with config and state shown
  side by side.

---

## 7. gNMIc commands for every read

- The **command preview** builds the one-line gNMIc command for the current read, for
  Get or for Subscribe in once, stream or poll mode, in bash or PowerShell.
- **No credentials in commands:** they use `$GNMI_USERNAME` and `$GNMI_PASSWORD`.
- **With jump hosts:** the command runs gNMIc on the last jump host through ssh.
- `canopy generate gnmic` does the same from the CLI.

---

## 8. Changing configuration, safely

- **Configure…** builds a gNMI Set (update, replace or delete), starting from the
  device's current value or from the schema.
- Every edit is **validated against the models** and shown as the SetRequest and the
  `gnmic set` command **before** anything is sent.
- **Applying needs an explicit confirmation.** Afterwards Canopy shows what changed: it
  reads the paths before and after, and diffs them.
- CLI: `canopy set … --dry-run` validates and previews; nothing is sent without `--yes`.
- **Read-only clusters** refuse every Set to their devices.

---

## 9. Snapshots and diffs

- A **snapshot** saves a read of the marked paths, with the device and the time.
- **Compare** two snapshots, or a snapshot with the device now: added, removed and
  changed leaves.
- **Ignore** paths that change on their own (counters, uptime).
- Use it before and after a change, to compare device against device, or vendor
  against vendor.

---

## 10. NetOp: network-operator clusters

- **Several clusters:** each with its own kubeconfig, context and jump hosts, switched
  in one click.
  - Add many at once from a kubeconfig. Canopy finds the contexts that actually serve
    network-operator Devices, with one read-only request each.
  - Kubeconfigs with exec logins (kubelogin) work. An expired login fails after 20
    seconds, with the command to sign in again.
- **Read-only clusters** for shared and production environments. Canopy refuses every
  change to them; reading, Topology and Verify still work.
- **Devices list:** grouped and filtered by name, address, provider or label.
- **Resources tab:** every object that configures the selected Device, with Ready and
  the failing condition.
  - **Pause / Resume** reconciliation, to test by hand.
  - **Verify** checks that the resource's intent is really on the device: it reads
    exactly the leaves the operator writes, taken from the provider's test fixtures.
  - **Verify removal** checks that a deleted resource's config is gone.
- **Samples:** apply or delete network-operator's example resources on any Device, like
  Tilt's sample buttons, with the YAML to review first.
- **Browse in Devices:** opens a cluster Device the way the operator reaches it (same
  address, credentials and CA), for schema, data and snapshots.

---

## 11. Topology: the fabric as a drawing

The **Topology** tab draws a cluster from its objects alone; no device is contacted.

**Three layers:**

| Layer | Shows |
|---|---|
| **Physical** | Devices, ports, cabling. Each link is checked against LLDP: *verified*, *mismatch*, *missing*, *unexpected* or *unknown*. |
| **Underlay** | OSPF and IS-IS adjacencies and BGP IP sessions (*up*, *inferred*, *down*, *missing*, *partial*), plus PIM and rendezvous points. |
| **Overlay** | BGP EVPN sessions and route reflectors, VTEPs, VXLAN tunnels per VNI, and the ports that carry each VNI. |

**Layout and navigation:**
- Groups such as AZs or sites become boxes, and roles become rows or columns: super
  spine, spine, leaf, border gateway, host.
- Roles come from Device labels or names, and a DCI router is placed between the AZs
  it joins.
- Large server crowds are summed up into one box.
- Groups can be collapsed, the drawing panned, zoomed and fitted.

**Click anything** (device, port, link, VNI) to see the objects behind it:
- the Interface with its addresses and conditions;
- what refers to it, and who owns it;
- each object's spec and status.

The selection is highlighted in the drawing and everything else fades.

**Problems are explained, not just coloured.** For example: "IS-IS isn't ready on both
ends, but BGP between their loopbacks is established, so the underlay works".

**Compare with the device:** reads each object's intent over gNMI, read-only, and marks
*in sync* or *drift*, listing the leaves that differ.

**Controls with a dry run first:**
- Edit spec, Admin up/down, Pause/Resume, Delete.
- The cluster and the operator's webhooks validate each change, and Canopy shows the
  diff field by field.
- Apply is only possible after a dry run passed.

**Live:** Canopy watches the cluster, so changes flash and are listed under Recent
changes.

**Export:** SVG or PNG of the whole drawing as shown, for slides and tickets.

---

## 12. Path trace

Pick two ports (or two switches, or hosts) on the drawing and Canopy traces a frame
between them on an overlay segment (VNI). The trace shows:
- **every hop** and what it does: ingress VTEP, spine transit, egress VTEP, border
  gateway re-wrap;
- **where VXLAN wraps and unwraps**, with the header stack on each stretch;
- **every equal-cost underlay path**, each in its own colour, with a dot running along
  it;
- **how broadcasts travel:** the multicast group and the PIM rendezvous point;
- or **why it can't get there**, for example "the two AZs have no border gateway
  carrying this VNI".

Extras:
- **Find hosts in the MAC tables:** where the devices learned each host MAC.
- **Compare with a capture:** in the lab, marks the links the frames really crossed.

---

## 13. Testing the operator

| Tool | What it does |
|---|---|
| **Fixtures** | Builds network-operator `.txtar` test fixtures from three snapshots (before, applied, deleted) and the resource YAML, then saves them into the operator checkout. |
| **Fixture run** | Runs a fixture against the real operator in the cluster, with a fake device in place of hardware. No real device is touched. |
| **Shadow target** | An in-memory gNMI device that stores whatever is set and returns it on Get. Embedded, or standalone with `canopy shadow`. |
| **Recording proxy** | A transparent gRPC proxy (gNMI and gNOI) that records what the operator sends. One click inserts it in front of a Device and removes it again. |

---

## 14. AI assistants (MCP)

`canopy mcp` gives AI assistants such as Claude Code direct, **read-only** access to
everything above, through the Model Context Protocol.

- **16 tools:**
  - clusters: `clusters`, `devices` (label filters), `resources`, `resource` (YAML);
  - topology: `topology_summary`, `topology_query`, `trace`, `verify`;
  - devices: `connections`, `capabilities`, `get`;
  - models: `schema_load`, `schema_search`, `schema_node`;
  - snapshots: `snapshots`, `snapshot_diff`.
- **Read-only by construction:**
  - Only read tools are registered, and a test pins that list.
  - No tool takes or returns a password.
- **Built for questions**, such as "which adjacencies aren't up?" or "trace VNI 100010
  from leaf02 to leaf01". The answers are compact text, capped in size.
- **Audited:** every call is logged with its arguments, duration and error.
- **For changes**, the server points the assistant to the CLI, with the instructions to
  run it. A change still needs the user's explicit approval.
- Setup: `claude mcp add --scope user canopy -- canopy mcp`. See [MCP.md](MCP.md).

---

## 15. Automation and scripting

- Every command takes `--output json`, which returns a stable envelope with
  `schemaVersion`, `ok`, and `result` or `error`.
- `--non-interactive` means no prompts.
- Exit codes:

| Code | Meaning |
|---|---|
| `0` | success |
| `1` | usage |
| `2` | connection or authentication |
| `3` | device error |
| `4` | model error |
| `5` | internal |

- **Terminal UI** (`canopy tui`): the same schema browsing and reads over SSH on a jump
  host.
- **Audit console:** every connect, read, change, snapshot, pause and fixture run is
  logged with its equivalent gNMIc or kubectl command, and saved to `audit.jsonl`.

---

## 16. Security and safety

- **The web UI listens on 127.0.0.1 only.** It needs a one-time token, then moves it
  into a cookie and out of the address bar. A strict Content-Security-Policy applies
  and CORS is off.
- **Credentials:**
  - Kept in memory; storing them is opt-in, in the keychain or the encrypted file.
  - Never in logs, snapshots, generated commands or browser storage.
- **SSH host keys** are verified; trusting a new one needs an explicit confirmation.
- **Changes are guarded:**
  - Device Sets: previewed, validated and confirmed.
  - Cluster changes: a dry run first.
  - Read-only clusters: refused.
  - Every change is in the audit log.
- **Kubernetes:** Canopy uses your own kube context and RBAC, and never escalates.

---

## 17. Suggested demo

A 15-minute walk-through on a lab:

1. **Connect a device** (`canopy ui`, + Connect device). Canopy detects the platform and
   loads the models by itself.
2. **Find a path:** search the schema (e.g. `admin-state`), read it, and show the
   generated gNMIc command.
3. **Snapshot, change, diff:** take a snapshot, change a description with Configure…
   (preview, confirm), then compare.
4. **Switch to NetOp:** pick a cluster, select a Device, show its Resources and
   **Verify** one.
5. **Topology:** the Physical layer with LLDP verification, then Underlay and Overlay.
   Click a VNI.
6. **Trace** between two hosts: show the hops, the VXLAN wrap and unwrap, and the
   equal-cost paths.
7. **MCP:** ask an AI assistant "summarize the problems in this cluster" or "trace VNI X
   from A to B", and show the answer coming from Canopy's tools.

---

## 18. Command cheat sheet

```bash
canopy ui                                   # web UI (loopback only)
canopy tui --conn leaf1                     # terminal UI
canopy connect -a 192.0.2.10:57400 --skip-verify
canopy get --conn leaf1 -p /system/information -f yaml
canopy tree --models nxos@10.4-3 --find admin-state
canopy models detect --conn leaf1 --fetch
canopy models search openconfig interf
canopy generate gnmic --conn leaf1 --mode stream
canopy set --conn leaf1 --update-path /system/name/host-name --update-value '"leaf1"' --dry-run
canopy snapshot take --conn leaf1 -p /interface
canopy operator devices
canopy operator verify interface leaf1-eth1-1 --device leaf1
canopy shadow --conn leaf1 --seed /system   # fake device seeded from a real one
canopy mcp                                  # MCP server for AI assistants
```

More: [README](../README.md), [Architecture](ARCHITECTURE.md), [MCP](MCP.md).
