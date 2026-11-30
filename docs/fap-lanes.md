# Lanes through Ovis's agent protocol (spike)

A spike, not the default runtime: Dori opens its lanes as FAP children of the lead, through the Ovis
server on this PC. It needs Ovis with **Lead agents** on (Settings > Agents, under "Let agents call
other agents"; Ovis main since #5069, FAP design section 11). It speaks the Sisyphus Labs FAP names Ovis
serves since #5075 (`thread_create`, `thread_send`, `thread_read`, `thread_interrupt`, `thread_close`,
`thread_set_model`, `thread_set_reasoning`, `ovis_report`, `ovis_claim`, `events`).

| Dori today (hc) | Through FAP (`dori fap ...`) |
|---|---|
| `hc run` a shell, then type `omo '<kickoff>'` into it | `fap start <key> --brief <file> --cwd <checkout>`: Ovis opens OmO in write mode in that checkout, in a new workspace named after the lane, with `DORI_LANE`, `DORI_HOME`, `DORI_RUNTIME=fap`, and the whole brief as its first message (several lines) |
| `dori report/ready` types into the lead's pane | the same commands inside such a lane call FAP `report`; the lead hears a `report` event and reads the text (`fap watch`, `fap reports <key>`) |
| a restarted lead (new pane) loses its lanes | `fap claim` takes every lane back with the secret kept in `$DORI_HOME/fap-lanes.json` (rotated on each claim) |
| hc ends a lane with its lead's pane | a lead's lanes run with hc's `outlive_parent` |
| picking a lane's model is manual | `fap model <key> [--model <provider/id>] [--effort <level>]` |
| no stop | `fap interrupt <key>`: only while its turn runs, never on a dialog |
| `hc kill` + `hc rm` | `fap close <key>`, audited |

What stays Dori's: wake-ups, lead-quiet, loops. Since #5101 Ovis queues a message sent to a working
lane (`delivery: auto`, the receipt says `follow_up`, at most eight per lane); `fap send --delivery`
picks another. `fap watch` hands each lane's `turn_ended` to the caller: the moment to flush a held inbox
instead of polling.

Demo (2026-11-30, private hc 0.1.18 and a private Ovis, OmO 5.1.86 on Claude Haiku):
`~/.dori-sa/reports/fap-dori/demo/` (`lead1.log`, `lead2.log`, `audit.jsonl`).
