// telemetry/smoke-test.js
//
// End-to-end check with no headset: spawns the relay, connects a consumer and a
// producer, and asserts the consumer sees snapshot -> update (with derived
// head-forward gaze) -> leave. Exits non-zero on failure.
//
//   node smoke-test.js
//
// Note: uses a distinct PORT so it won't clash with a relay you already run.

const { spawn } = require('child_process');
const { WebSocket } = require('ws');

const PORT = 8099;
const BASE = `ws://localhost:${PORT}`;
let relay, failed = false;

const wait = (ms) => new Promise(r => setTimeout(r, ms));
function fail(msg) { console.error('  ✗ ' + msg); failed = true; }
function ok(msg) { console.log('  ✓ ' + msg); }

(async () => {
  relay = spawn(process.execPath, [__dirname + '/relay.js'], { env: { ...process.env, PORT, TTL_MS: 1500, SWEEP_MS: 300 } });
  relay.stdout.on('data', d => process.stdout.write('[relay] ' + d));
  relay.stderr.on('data', d => process.stderr.write('[relay:err] ' + d));
  await wait(500);

  const events = [];
  const consumer = new WebSocket(`${BASE}/consume`);
  consumer.on('message', raw => events.push(JSON.parse(raw)));
  await once(consumer, 'open');
  await wait(100);
  if (events[0] && events[0].type === 'snapshot') ok('consumer got snapshot on connect');
  else fail('no snapshot on connect');

  // producer sends a pose looking straight down -Z (identity quaternion).
  // Su reloj va CINCO HORAS desviado del nuestro a propósito: es lo que el relay
  // tiene que estimar y descontar para que `srv` sirva de eje común entre cascos.
  const SKEW = 5 * 3600 * 1000;
  const clientNow = () => Date.now() - SKEW;
  const producer = new WebSocket(`${BASE}/ingest`);
  producer.on('message', raw => {                    // responder la sonda de reloj
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (m.ping !== undefined) producer.send(JSON.stringify({ pong: m.ping, c: clientNow() }));
  });
  await once(producer, 'open');
  producer.send(JSON.stringify({ hello: 'smoke-1', meta: { mode: 'vr' } }));   // sin frame: el relay asume local-floor
  await wait(50);
  const sentAt = Date.now();
  producer.send(JSON.stringify({ b: [{ t: clientNow(), w: 1000, mt: 0, p: [0, 1.6, 0], q: [0, 0, 0, 1], z: 0, f: -1 },
                                     { t: clientNow() + 50, w: 1050, mt: 0.05, p: [0, 1.6, 0], q: [0, 0, 0, 1], z: 0, f: -1 }] }));
  await wait(150);

  const upd = events.find(e => e.type === 'update' && e.id === 'smoke-1');
  if (upd) ok('consumer received update for producer');
  else fail('no update received');

  // Cada muestra lleva su propio reloj de captura: si el relay lo perdiera, un
  // lote entero se colapsaría en el instante de llegada y ya no habría forma de
  // alinear dos cascos entre sí (ver docs/telemetry.md → Wire protocol).
  const ws = events.filter(e => e.type === 'update' && e.id === 'smoke-1').map(e => e.w);
  if (ws.length === 2 && ws[0] === 1000 && ws[1] === 1050)
    ok('per-sample capture clock survives the batch');
  else fail('capture clock lost or collapsed in the batch: ' + JSON.stringify(ws));

  // El offset estimado tiene que devolver las cinco horas: `srv` de la primera
  // muestra cae donde el productor la mandó, no cinco horas antes. En loopback el
  // viaje es de microsegundos; 50 ms de margen es holgura de scheduler, no de red.
  const srv = events.filter(e => e.type === 'update' && e.id === 'smoke-1').map(e => e.srv);
  if (srv[0] != null && Math.abs(srv[0] - sentAt) < 50 && Math.abs((srv[1] - srv[0]) - 50) < 2)
    ok(`relay put a 5 h-skewed player on its own clock (off by ${Math.round(srv[0] - sentAt)} ms)`);
  else fail('clock sync wrong or missing: srv=' + JSON.stringify(srv) + ' sentAt=' + sentAt);

  if (upd && upd.gaze && Math.abs(upd.gaze[0]) < 1e-6 && Math.abs(upd.gaze[1]) < 1e-6 && Math.abs(upd.gaze[2] + 1) < 1e-6)
    ok('relay derived head-forward gaze = [0,0,-1] for identity quaternion');
  else fail('gaze derivation wrong: ' + JSON.stringify(upd && upd.gaze));

  // Marco de coordenadas: el consumidor tiene que saber si p/q vienen en el
  // local-floor del casco (VR) o en el de la sala (AR). Sin declarar, local-floor.
  if (upd && upd.frame === 'local-floor') ok('update carries frame, defaulting to local-floor');
  else fail('frame missing or wrong on update: ' + JSON.stringify(upd && upd.frame));

  const arProducer = new WebSocket(`${BASE}/ingest`);
  await once(arProducer, 'open');
  arProducer.send(JSON.stringify({ hello: 'smoke-ar', meta: { mode: 'ar', frame: 'room' } }));
  await wait(50);
  arProducer.send(JSON.stringify({ b: [{ t: 1, mt: 0, p: [1, 1.6, -2], q: [0, 0, 0, 1], z: 0, f: -1 }] }));
  await wait(150);
  const arUpd = events.find(e => e.type === 'update' && e.id === 'smoke-ar');
  if (arUpd && arUpd.frame === 'room') ok('AR player declared frame=room and it reached the consumer');
  else fail('AR frame not propagated: ' + JSON.stringify(arUpd && arUpd.frame));
  arProducer.close();

  // A player that is having its voice recorded says so in the hello, and the
  // relay must put it on the records the way it does `frame` — otherwise the
  // poses arrive with no way of telling which audio file they belong to.
  const recProducer = new WebSocket(`${BASE}/ingest`);
  await once(recProducer, 'open');
  recProducer.send(JSON.stringify({ hello: 'smoke-rec', meta: { mode: 'vr', frame: 'local-floor', rec: '2026-09-21T07-40-29-861Z_smoke-rec' } }));
  await wait(50);
  recProducer.send(JSON.stringify({ b: [{ t: 1, mt: 0, p: [0, 1.6, 0], q: [0, 0, 0, 1], z: 0, f: -1 }] }));
  await wait(150);
  const recUpd = events.find(e => e.type === 'update' && e.id === 'smoke-rec');
  if (recUpd && recUpd.rec === '2026-09-21T07-40-29-861Z_smoke-rec') ok('the voice recording reference rides on every pose record');
  else fail('rec not propagated: ' + JSON.stringify(recUpd && recUpd.rec));
  // And a player with no recording says null rather than nothing: a consumer
  // reading `rec === undefined` cannot tell "not recorded" from "old relay".
  if (recUpd && arUpd && arUpd.rec === null) ok('and it is null, not absent, when nobody is recording');
  else fail('rec should be null for a player that is not recording: ' + JSON.stringify(arUpd && arUpd.rec));
  // Hand / controller poses ride on the record as `h`, null when absent.
  recProducer.send(JSON.stringify({ b: [{ t: 2, mt: 0, p: [0, 1.6, 0], q: [0, 0, 0, 1], z: 0, f: -1,
                                           h: { l: [0.1, 1, -0.3, 0, 0, 0, 1] } }] }));
  await wait(150);
  const hUpd = events.filter(e => e.type === 'update' && e.id === 'smoke-rec').pop();
  if (hUpd && hUpd.h && hUpd.h.l && hUpd.h.l[0] === 0.1 && !hUpd.h.r) ok('hand/controller poses (h) reach the consumer');
  else fail('h not propagated: ' + JSON.stringify(hUpd && hUpd.h));
  if (recUpd && recUpd.h === null) ok('and h is null when the sample has none');
  else fail('h should be null without hands: ' + JSON.stringify(recUpd && recUpd.h));
  // Interactions are their own signal: {s:'event'} → {type:'event'}, never a pose.
  recProducer.send(JSON.stringify({ s: 'event', b: [
    { t: 3, w: 1000, media_t: 12.5, name: 'select', value: 'SAX', hand: 'right' },
    { t: 4, w: 1001, media_t: 12.6, name: 'button_down', value: 'trigger', hand: 'left' },
    { value: 'no-name' }] }));
  await wait(150);
  const evs = events.filter(e => e.type === 'event' && e.id === 'smoke-rec');
  if (evs.length === 2 && evs[0].name === 'select' && evs[0].value === 'SAX' && evs[0].hand === 'right' && evs[0].mt === 12.5 && evs[1].value === 'trigger')
    ok('events reach the consumer as their own signal (name, value, hand, media time; nameless dropped)');
  else fail('events not propagated: ' + JSON.stringify(evs));
  if (!events.some(e => e.type === 'update' && e.id === 'smoke-rec' && e.t === 3)) ok('and an event never shows up as a pose');
  else fail('an event was treated as a pose');
  recProducer.close();

  // drop producer -> expect a leave (either on close or via TTL sweep)
  producer.close();
  await wait(1600);
  if (events.some(e => e.type === 'leave' && e.id === 'smoke-1')) ok('consumer received leave after producer left');
  else fail('no leave received');

  consumer.close();
  cleanup();
  console.log(failed ? '\nSMOKE TEST FAILED' : '\nSMOKE TEST PASSED');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); cleanup(); process.exit(1); });

function once(ws, ev) { return new Promise((res, rej) => { ws.on(ev, res); ws.on('error', rej); }); }
function cleanup() { if (relay) try { relay.kill(); } catch (_) {} }
