# Lanes on another PC

`dori start <key> --brief FILE --machine <name> [--cwd DIR]` opens a lane on another PC through an
[Ovis](https://github.com/devswha/ovis) HTTP API instead of herdr or hc. Status, `send`, the duty loop
(queued delivery, nudges, lost-lane detection) and `done` work for it as for a local lane. The session runtime
is `ovis` (`src/runtime/ovis/`); its refs are `ovis:<machine>@<pane id>`.

## Through the relay (no SSH, no Tailscale)

The recommended setup: this PC's own Ovis holds the other PC as a relay PC, and Dori talks only to this PC's
Ovis on its loopback address. Every request to the other PC then goes through `/api/machines/<id>/...` and the
end-to-end encrypted Ovis relay.

1. Both PCs run Ovis with the relay on. Add the other PC to this PC's Ovis once: on the other PC, show a code
   to type (Settings, Devices and PCs, Connect, or `POST /api/relay/code` from that PC itself), and on this
   PC `POST /api/machines/relay/code` with it, check that the `server_id` it found is the other PC's, then
   `POST /api/machines/relay` with `{ "found": "<ticket>", "name": "old-desktop" }` (both with
   `x-herdr-machine: 1` and `x-herdr-update: 1`). `GET /api/machines` then lists it with `kind: "relay"` and
   its `route` (`relay`, or `direct` while that PC's direct listener answers; turn it off there with
   `POST /api/relay/direct {"on": false}` to keep every request on the relay).
2. Name it in `$DORI_HOME/machines.json` (mode `0600`):

```json
{
  "old-desktop": { "url": "http://127.0.0.1:7317", "machine": "<Ovis PC id>", "agent": "claude --permission-mode acceptEdits" }
}
```

- `url` is the Ovis that answers. With `machine` the requests go through it to that PC
  (`/api/machines/<machine>/...`); without it `url` is that PC's own Ovis.
- `token` (an Ovis token, sent as `Authorization: Bearer`) or `device` (a paired-device token, sent as the
  `ovis_device` cookie) is needed for any Ovis but this PC's own on a loopback address.
- `agent` is the command a lane runs there, when it differs from this PC's `DORI_AGENT_CMD`. Letters, digits,
  spaces and `_./=-` only.

## What happens

- `start` calls `POST workspace/create` with `cwd` (`--cwd`, a path on that PC), then types into its shell a few
  short lines that write the brief plus the remote lane rules to `~/.dori-lanes/<key>.brief.md` (as base64,
  1000 characters a line, since a terminal cuts text typed ahead of the shell at 4096 characters a line), empty
  `~/.dori-lanes/<key>.md` and run `DORI_LANE=<key> <agent> 'Read your brief at ...'`. It waits up to 60 s for an
  agent to show up in the pane and closes the pane when none does. The shell must be POSIX with `base64`.
- Status is `GET session` (Ovis's agent detection, herdr's words, with the omo idle-screen check through
  `GET pane/read`). A message is typed as one line with `POST pane/input` and submitted with an Enter through
  `POST pane/keys`. `done` calls `POST pane/close`. A PC that cannot be reached is a failed read
  (`lane-failed`), never a lost lane.
- That PC has no dori, so the lane reports by appending `## REPORT`, `## REPORT waiting|working` and `## READY`
  entries (READY with `evidence: <link>` lines), each closed by a `## END` line, to `~/.dori-lanes/<key>.md` on
  its own PC. Each duty tick reads it with `GET fs/file` and applies the closed entries it has not applied yet
  through the usual report and ready, so the lead hears of it as of a local lane. A READY without text or
  evidence is sent back to the lane. A pane that closed is read once more before the lane counts as lost.

## Who can forge a report

A report is whatever the duty loop reads from `~/.dori-lanes/<key>.md` on the lane's own PC, for a lane this
home started there. So anything that can write that file can report for that lane: the lane's agent, any
process running as that user on that PC, and any device paired to that PC's Ovis with drive access (it can type
into its terminals). The relay cannot: it carries only the Noise-encrypted channel between the two Ovis
servers, pinned to that PC's key. Another PC cannot either, and no lane can report as another lane or as a lane
of another PC: the file is read only for the lanes of that machine and key.

## Limits

- The dori-mode skill does not reach these lanes.
- A Windows PC (no POSIX shell) is not supported.
- `dori migrate` does not move a lane to or from another PC.
