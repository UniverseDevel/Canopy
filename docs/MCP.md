# Canopy as an MCP server

`canopy mcp` serves Canopy's read-only tools to AI assistants that speak the
[Model Context Protocol](https://modelcontextprotocol.io) (Claude Code, Claude
Desktop, other MCP clients). The client starts it and talks to it over stdin and
stdout: no port is opened and no token is needed.

## What it can't do

The server is read-only by construction: only read tools are registered.

- No gNMI Set.
- No applying, deleting or pausing cluster objects.
- No proxy changes.
- No saving connections or passwords.

No tool accepts or returns a password, key or token. Credentials come from where Canopy
already keeps them:
- the OS keychain or the encrypted password file of a saved connection;
- `GNMI_USERNAME` / `GNMI_PASSWORD`;
- for the operator's Devices, their Secrets, read the way the operator reads them.

The list of tools is pinned in a test (`internal/mcpserver/server_test.go`), so a new
tool is a deliberate change.

## Tools

| Tool | What it returns |
|---|---|
| `clusters` | The saved clusters of the NetOp workspace (name, kube context, active, read-only). |
| `devices` | A cluster's Devices: provider, address, Ready, phase, model, firmware, labels. `labels` filters by `key=value` or `key`. |
| `resources` | The objects that configure one Device, with Ready and the failing condition. |
| `resource` | One object as YAML: spec, status, references, owner. |
| `topology_summary` | Counts by state, plus every problem: links not verified, sessions not up, objects not ready. |
| `topology_query` | Filtered rows of devices, links, sessions (BGP, OSPF, IS-IS), segments, externals or resources. |
| `trace` | A frame's path on an overlay segment between two ports, or why it can't get there. |
| `verify` | One resource against its device (read-only Get of the fixture's leaves). |
| `connections` | The saved device connections (no passwords; whether one is stored). |
| `capabilities` | A device's gNMI version, encodings and models. |
| `get` | A gNMI Get, as `path = value` lines or as JSON. |
| `schema_load` | Makes a YANG model set the current schema, either by source and version or detected from a device. |
| `schema_search`, `schema_node` | Search the loaded models; one node with its type, description and children. |
| `snapshots`, `snapshot_diff` | Saved snapshots, and the diff of two or of one against the device now. |

**Picking the cluster or device:**
- `cluster` is a saved cluster's name; empty means the active one, as in the UI.
- Device tools take either `connection` (a saved connection) or `device` (a cluster's
  Device, reached with the operator's credentials, plus `cluster`).
- Sessions stay open for the server's lifetime.

**Limits and logging:**
- Answers are capped (`--max-bytes`, default 50 000 bytes). A cut answer says so and
  how to narrow it.
- Every call is logged as one JSON line (time, tool, arguments, duration, error) to
  `mcp-audit.log` in Canopy's config folder. Change the file with `--audit-file`, or
  turn logging off with `--no-audit`.

## The CLI for everything else

The server's instructions send agents here for anything the tools don't do. It's the
same `canopy` program; the instructions name its path, and inside WSL the
`wsl.exe -d <distro> -- <path>` form for an agent on Windows.

**How to run it:**
- Add `--output json --non-interactive`: one JSON envelope (`schemaVersion`, `ok`,
  `result` or `error`), and no prompts. Exit codes: `0` success, `1` usage,
  `2` connection or authentication, `3` device error, `4` model error, `5` internal.
- `canopy help <command>` (or `<command> --help`) lists the flags.
- Credentials as for the tools: a saved connection (`-c <name>`), `GNMI_USERNAME` /
  `GNMI_PASSWORD`, or the Device's Secret. Never put a password on the command line.
- The `operator` commands take `--kubeconfig` and `--context`; the `clusters` tool
  gives both for each saved cluster.

**Changes** need the user's explicit approval of that specific change, and only on lab
devices; a cluster marked read-only is never changed.

| Task | Command |
|---|---|
| Change device config | `canopy set -c <conn> --update-path … --update-value '<json>'` (also `--replace-path`, `--delete`, `--file`). `--dry-run` validates and previews; nothing is sent without `--yes`. |
| Pause or resume a resource | `canopy operator pause\|resume KIND NAME -n <ns>` (pausing a Device pauses all its resources) |
| Put a recording proxy in front of a Device | `canopy proxy …`, then `canopy operator insert-proxy` / `remove-proxy` |
| Save or list connections | `canopy conn …` |
| Test fixtures (`.txtar`) | `canopy fixture …` |
| Download or detect YANG model sets | `canopy models …` |
| An in-memory gNMI target for tests | `canopy shadow …` |
| The gNMIc command for a read | `canopy generate gnmic …` |
| Read-only, also as tools | `get`, `connect` (capabilities), `snapshot`, `operator devices\|resources\|verify\|connect` |

More examples and the TLS and SSH jump host options: the README's
[Use](../README.md#use) section.

## Register it

**Claude Code**, for all your projects:

```bash
claude mcp add --scope user canopy -- canopy mcp
```

**Canopy in WSL, Claude Code on Windows:**

```powershell
claude mcp add --scope user canopy -- wsl.exe -d Ubuntu-24.04 -- /home/<user>/bin/canopy mcp
```

**Other clients** take the same command in their MCP configuration, for example:

```json
{ "mcpServers": { "canopy": { "command": "canopy", "args": ["mcp"] } } }
```

`canopy mcp --kubeconfig … --kube-context … --operator-jump …` set the defaults for
clusters whose saved settings leave them empty, like the same flags of `canopy ui`.
