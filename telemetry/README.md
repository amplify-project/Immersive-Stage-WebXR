# telemetry/ — in-memory pose relay

Standalone WebSocket relay that fans each player's head pose + gaze out to an
external render (e.g. Unity). No Redis, no database — ephemeral by design.

```bash
npm install
npm start                      # :8090  → /ingest (players)  /consume (render)
npm run sim -- --clients 5     # embedded relay + 5 fake players — point Unity at /consume
npm test                       # end-to-end smoke test, no headset
```

**With a headset you do not run any of this.** `npm install` here once, then
`node server.js` at the repo root: it hosts the relay on the player's own HTTPS
port via `createRelay({ server })`, so `/ingest` and `/consume` share the origin
and certificate the headset already accepted. A relay on its own port would need
its own certificate, accepted separately, and the failure is silent. Check
`https://<PC-IP>:60000/telemetry/health` from the Quest to see it connected.

Run it standalone (the commands above) for the simulator, for a relay on another
machine, or behind nginx. See [`../docs/telemetry.md`](../docs/telemetry.md) for
the wire protocol and the `TLS=on` / `TLS_KEY` / `TLS_CERT` options.

`simulator.js` is the quickest way to develop the Unity consumer: one command
brings up a relay and N simulated players (seated apart, heads moving). Flags:
`--clients N --rate Hz --port P --url <ingest> --churn R --seconds S`. Each simulated
player also sends both hands (`h`, one in four loses its left now and then) and an
odd interaction `event` (select / button), so the hand and event paths can be
checked without a headset, against this relay or a remote gateway.

Nothing is persisted — the relay is in-memory by design. To keep a session,
record it: `recorder.js` is one more `/consume` client writing a CSV row per
sample, so it runs beside the Unity render without disturbing it, and from any
machine. Ctrl-C (or `--seconds N`) closes the file and prints a summary.
The pose CSV carries the head and, in its last 14 columns, both hands or
controllers (`lx…lqw`, `rx…rqw`). Interactions (pinch, grab, menu, controller
buttons) are a different signal and go to a second file beside it,
`<out>.events.csv`.

```bash
node recorder.js --url wss://<PC-IP>:60000/consume --out session.csv
```

Full protocol, client config and a Unity/C# consumer: [`../docs/telemetry.md`](../docs/telemetry.md).

The player client lives separately in `../src/telemetry/Telemetry.js` and is
wired into `../index.html` (opt-in via `scene.json` → `telemetry.enabled`).
