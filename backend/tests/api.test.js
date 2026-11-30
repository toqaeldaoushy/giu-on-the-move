// End-to-end tests. They need DATABASE_URL to point at a database loaded with the project data
// (supabase/01 to 04). See tests/run_with_local_postgres.py, which sets that up on a throw-away Postgres.
import { before, after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { io as ioc } from 'socket.io-client';
import { createPool } from '../src/db.js';
import { createServer } from '../src/server.js';
import { seedCredentials } from '../scripts/seed-credentials.js';
import { formatLocal, parseLocal } from '../src/time.js';
import { haversineKm } from '../src/geo.js';

const RUN = 28;          // Thursday 13:45, Bus #04, Ahmed Hassan (driver1), still scheduled in the data
const pool = createPool();
let server; let base;
const sockets = [];

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const login = async (u) => (await call('POST', '/auth/login', { body: { username: u, password: 'demo1234' } })).body.token;
const login2 = async (u, password) => (await call('POST', '/auth/login', { body: { username: u, password } })).body.token;
function connect(token) {
  return new Promise((resolve, reject) => {
    const s = ioc(base, { auth: { token }, transports: ['websocket'] });
    sockets.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
const once = (s, ev, ms = 4000) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`timed out waiting for ${ev}`)), ms);
  s.once(ev, (m) => { clearTimeout(t); res(m); });
});
const emitAck = (s, ev, msg) => new Promise((res) => s.emit(ev, msg, res));

before(async () => {
  await seedCredentials(pool, 'demo1234');
  server = createServer({ pool });
  base = `http://127.0.0.1:${await server.listen(0)}`;
});
after(async () => {
  sockets.forEach((s) => s.close());
  await server.close();
});

describe('login and roles', () => {
  it('refuses a wrong password and an unknown user the same way', async () => {
    const a = await call('POST', '/auth/login', { body: { username: 'driver1', password: 'wrong' } });
    const b = await call('POST', '/auth/login', { body: { username: 'nobody', password: 'demo1234' } });
    assert.equal(a.status, 401);
    assert.equal(b.status, 401);
    assert.equal(a.body.error, b.body.error);
  });
  it('logs in the demo users', async () => {
    const r = await call('POST', '/auth/login', { body: { username: 'student01', password: 'demo1234' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.role, 'rider');
    assert.ok(r.body.token);
  });
  it('needs a login for everything else, and rejects a fake token', async () => {
    assert.equal((await call('GET', '/timetable')).status, 401);
    assert.equal((await call('GET', '/timetable', { token: 'fake' })).status, 401);
  });
  it('keeps each role to its own actions', async () => {
    const rider = await login('student01');
    const drv = await login('driver1');
    assert.equal((await call('GET', '/admin/overview', { token: rider })).status, 403);
    assert.equal((await call('GET', '/admin/overview', { token: drv })).status, 403);
    assert.equal((await call('POST', `/driver/runs/${RUN}/start`, { token: rider })).status, 403);
    assert.equal((await call('POST', '/alerts', { token: drv, body: {} })).status, 403);
  });
  it('reports the (simulated) clock', async () => {
    const r = await call('GET', '/time');
    assert.equal(r.body.simulated, true);
    assert.ok(Math.abs(parseLocal(r.body.now) - parseLocal('2026-10-08T13:40:00')) < 120000);
  });
});

describe('timetable and privacy', () => {
  it('shows the five trips of the day with the driver and bus', async () => {
    const rider = await login('student01');
    const r = await call('GET', '/timetable?date=2026-10-08', { token: rider });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.runs.map((x) => x.scheduledTime), ['08:00', '10:00', '13:45', '15:30', '17:30']);
    const run = r.body.runs.find((x) => x.id === RUN);
    assert.equal(run.driver.name, 'Ahmed Hassan');
    assert.equal(run.bus.number, '04');
    assert.equal(run.live.statusLabel, 'Not started');
  });
  it('lists only the driver\'s own trips for the driver app, and lets the driver read a trip\'s live state', async () => {
    const drv = await login('driver1');
    const mine = await call('GET', '/driver/runs?date=2026-10-08', { token: drv });
    assert.equal(mine.status, 200);
    assert.ok(mine.body.runs.length >= 1);
    assert.ok(mine.body.runs.every((x) => x.driver.name === 'Ahmed Hassan'));
    assert.ok(mine.body.runs.some((x) => x.id === RUN));
    const other = await call('GET', '/driver/runs?date=2026-10-08', { token: await login('driver2') });
    assert.ok(!other.body.runs.some((x) => x.id === RUN));
    const live = await call('GET', `/runs/${RUN}/live`, { token: drv });
    assert.equal(live.status, 200);
    assert.equal(live.body.status, 'scheduled');
    assert.equal((await call('GET', '/driver/runs', { token: await login('student01') })).status, 403);
  });
  it('marks finished and cancelled trips', async () => {
    const rider = await login('student01');
    const done = await call('GET', '/runs/26/live', { token: rider });
    assert.equal(done.body.live.statusLabel, 'Arrived');
    const cancelled = await call('GET', '/runs/25/live', { token: rider });
    assert.equal(cancelled.body.live.statusLabel, 'Cancelled');
  });
  it('shows a driver\'s phone to riders only when the driver agrees and the admin approves, but always to the admin', async () => {
    const hidden = (await pool.query(
      `select r.id from trip_runs r join users u on u.id = r.driver_id where u.share_phone = false limit 1`)).rows[0].id;
    const shared = (await pool.query(
      `select r.id, u.username from trip_runs r join users u on u.id = r.driver_id
        where u.share_phone and u.phone_consent order by r.id limit 1`)).rows[0];
    const rider = await login('student01');
    const admin = await login('admin');
    assert.equal((await call('GET', `/runs/${hidden}/live`, { token: rider })).body.driver.phone, null);
    assert.match((await call('GET', `/runs/${shared.id}/live`, { token: rider })).body.driver.phone, /^\+20-000-000-/);
    assert.match((await call('GET', `/runs/${hidden}/live`, { token: admin })).body.driver.phone, /^\+20-000-000-/);

    // The driver withdraws consent: riders no longer see the number, although the admin's approval stays
    const drv = await login(shared.username);
    const off = await call('PATCH', '/driver/profile', { token: drv, body: { phoneConsent: false } });
    assert.equal(off.status, 200);
    assert.deepEqual([off.body.phoneConsent, off.body.phoneApproved], [false, true]);
    assert.equal((await call('GET', `/runs/${shared.id}/live`, { token: rider })).body.driver.phone, null);
    const forAdmin = (await call('GET', `/runs/${shared.id}/live`, { token: admin })).body.driver;
    assert.deepEqual([forAdmin.sharesPhone, forAdmin.phoneConsent, forAdmin.phoneVisible], [true, false, false]);
    assert.equal((await call('PATCH', '/driver/profile', { token: drv, body: { phoneConsent: 'yes' } })).status, 400);
    assert.equal((await call('PATCH', '/driver/profile', { token: drv, body: { phoneConsent: true } })).body.phoneConsent, true);
    assert.match((await call('GET', `/runs/${shared.id}/live`, { token: rider })).body.driver.phone, /^\+20-000-000-/);
    assert.equal((await call('GET', '/driver/profile', { token: drv })).body.phoneConsent, true);

    // Only the driver can read or change the driver's own setting
    assert.equal((await call('GET', '/driver/profile')).status, 401);
    assert.equal((await call('PATCH', '/driver/profile', { token: rider, body: { phoneConsent: true } })).status, 403);
    assert.equal((await call('PATCH', '/driver/profile', { token: admin, body: { phoneConsent: true } })).status, 403);
  });
});

describe('a live trip, from the driver\'s phone to the rider\'s screen', () => {
  let driverToken; let riderToken; let adminToken; let route;
  let driverSock; let riderSock; let adminSock;
  const start = parseLocal('2026-10-08T13:46:00');

  // a point ON the route path, "fraction" of the way from the campus towards the pickup point (the 13:45 trip
  // is outbound). The real route bends and turns, so the point is found by distance along the path.
  const pointAt = (fraction) => {
    const pts = [...route.points].reverse();               // campus first
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + haversineKm(pts[i - 1], pts[i]));
    const target = fraction * cum[cum.length - 1];
    let i = 1;
    while (i < pts.length - 1 && cum[i] < target) i++;
    const t = (target - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1e-9);
    return { lat: pts[i - 1].lat + (pts[i].lat - pts[i - 1].lat) * t, lon: pts[i - 1].lon + (pts[i].lon - pts[i - 1].lon) * t };
  };
  const ping = (fraction, speed, secondsAfterStart) =>
    ({ runId: RUN, ...pointAt(fraction), speedKmh: speed, timestamp: formatLocal(start + secondsAfterStart * 1000) });

  before(async () => {
    driverToken = await login('driver1');
    riderToken = await login('student01');
    adminToken = await login('admin');
    route = (await call('GET', '/route', { token: riderToken })).body;
    driverSock = await connect(driverToken);
    riderSock = await connect(riderToken);
    adminSock = await connect(adminToken);
  });

  it('does not accept positions before the trip has started', async () => {
    const ack = await emitAck(driverSock, 'driver:ping', ping(0, 60, 0));
    assert.equal(ack.ok, false);
    assert.equal(ack.status, 409);
  });

  it('lets the assigned driver start the trip once, and not another driver', async () => {
    const other = await login('driver2');
    assert.equal((await call('POST', `/driver/runs/${RUN}/start`, { token: other })).status, 403);
    const statusEvent = once(riderSock, 'trip:status');
    await emitAck(riderSock, 'watch', { runId: RUN });
    assert.equal((await call('POST', `/driver/runs/${RUN}/start`, { token: driverToken })).status, 200);
    assert.equal((await statusEvent).status, 'in_progress');
    assert.equal((await call('POST', `/driver/runs/${RUN}/start`, { token: driverToken })).status, 409);
  });

  it('sends each position to the rider with a falling ETA, and alerts the rider once before their stop', async () => {
    // The 13:45 trip is outbound (campus -> pickup), so its last stop is the first stop of the route.
    const lastStop = route.stops[0];
    assert.equal((await call('POST', '/alerts', { token: riderToken, body: { runId: RUN, stopId: lastStop.id, minutesBefore: 10 } })).status, 201);
    const alerts = [];
    const onAlert = (m) => alerts.push(m);
    riderSock.on('alert:due', onAlert);
    const etas = [];
    for (const [i, f] of [0.05, 0.25, 0.5, 0.75, 0.97].entries()) {
      const event = once(riderSock, 'bus:position');
      const ack = await emitAck(driverSock, 'driver:ping', ping(f, 80, i * 30));
      assert.equal(ack.ok, true);
      const m = await event;
      assert.equal(m.runId, RUN);
      assert.ok(Math.abs(m.position.lat - pointAt(f).lat) < 1e-6);
      etas.push(m.etaMinutes);
    }
    assert.deepEqual(etas, [...etas].sort((a, b) => b - a), `ETA should fall: ${etas}`);
    // 45 km route, 71 min planned (38 km/h). At 5%: half planned, half measured speed (80 km/h) -> about 43 min.
    assert.ok(etas[0] >= 40 && etas[0] <= 47, `first ETA about 43 min (planned and measured speed mixed), got ${etas[0]}`);
    // Half way: the measured 80 km/h gets its full weight of 75% (the plan keeps 25%):
    // 0.25 x 38 + 0.75 x 80 = 69.5 km/h -> 22.5 km in about 19 min.
    assert.ok(etas[2] >= 17 && etas[2] <= 21, `half way: about 19 min, got ${etas[2]}`);
    assert.ok(etas[4] <= 1, `almost there: ${etas[4]}`);
    // The alert goes out once, when the stop is 10 minutes away or less (here at 75% of the way, about 10 min left).
    await new Promise((r) => setTimeout(r, 200));
    riderSock.off('alert:due', onAlert);
    assert.equal(alerts.length, 1, `one alert expected, got ${alerts.length}`);
    assert.equal(alerts[0].stopId, lastStop.id);
    assert.ok(alerts[0].etaMinutes <= 10);
    assert.equal((await call('DELETE', `/alerts/${alerts[0].alertId}`, { token: riderToken })).status, 200);
  });

  it('ignores a repeated position and refuses invalid ones', async () => {
    const again = await emitAck(driverSock, 'driver:ping', ping(0.97, 80, 4 * 30));
    assert.deepEqual({ ok: again.ok, duplicate: again.duplicate }, { ok: true, duplicate: true });
    const bad = await emitAck(driverSock, 'driver:ping', { ...ping(0.5, 80, 200), lat: 200 });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 400);
    const other = await connect(await login('driver2'));
    const stolen = await emitAck(other, 'driver:ping', ping(0.5, 80, 210));
    assert.equal(stolen.status, 403);
  });

  it('also accepts positions over plain HTTP', async () => {
    const r = await call('POST', `/driver/runs/${RUN}/pings`, { token: driverToken, body: ping(0.6, 70, 230) });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
  });

  it('says "Delayed" when the bus crawls for twenty minutes, and tells riders with a reminder once', async () => {
    const reminder = await call('POST', '/alerts', { token: riderToken, body: { runId: RUN, stopId: route.stops[0].id, minutesBefore: 2 } });
    assert.equal(reminder.status, 201);
    const delays = [];
    const onDelay = (m) => delays.push(m);
    riderSock.on('trip:delayed', onDelay);
    // The ETA uses the average speed since departure, so a short stop does not flip the label;
    // twenty minutes at 5 km/h pulls the average down far enough to make the bus late on the 71-minute plan.
    let last;
    for (let i = 0; i < 40; i++) {
      const event = once(riderSock, 'bus:position');
      await emitAck(driverSock, 'driver:ping', ping(0.4, 5, 300 + i * 30));
      last = await event;
    }
    assert.equal(last.statusLabel, 'Delayed');
    assert.ok(last.delayMinutes > 5);
    await new Promise((r) => setTimeout(r, 200));
    riderSock.off('trip:delayed', onDelay);
    assert.equal(delays.length, 1, `one delay notice expected, got ${delays.length}`);
    assert.equal(delays[0].runId, RUN);
    assert.ok(delays[0].delayMinutes > 5);
    assert.equal((await call('DELETE', `/alerts/${reminder.body.id}`, { token: riderToken })).status, 200);
  });

  it('gives the ETA to a rider\'s stop and knows when the bus has passed it', async () => {
    const stops = route.stops;
    const ahead = await call('GET', `/runs/${RUN}/live?stopId=${stops[1].id}`, { token: riderToken });
    assert.equal(ahead.body.live.stop.passed, false);
    const passed = await call('GET', `/runs/${RUN}/live?stopId=${stops[stops.length - 1].id}`, { token: riderToken });
    assert.equal(passed.body.live.stop.passed, true);
  });

  it('tells the admin about problems reported by the driver, and about "bus full" reports from riders', async () => {
    const problem = once(adminSock, 'report:new');
    const r = await call('POST', `/driver/runs/${RUN}/problems`, { token: driverToken, body: { type: 'traffic_delay', note: 'Accident on the ring road' } });
    assert.equal(r.status, 201);
    const m = await problem;
    assert.equal(m.type, 'traffic_delay');
    assert.equal((await call('POST', `/driver/runs/${RUN}/problems`, { token: driverToken, body: { type: 'volcano' } })).status, 400);

    const full = once(adminSock, 'report:new');
    assert.equal((await call('POST', `/runs/${RUN}/full-report`, { token: riderToken })).status, 201);
    assert.equal((await full).kind, 'rider_full');
    assert.equal((await call('POST', `/runs/${RUN}/full-report`, { token: riderToken })).body.duplicate, true);
    const reports = await call('GET', '/admin/reports?date=2026-10-08', { token: adminToken });
    assert.equal(reports.body.problems.length, 1);
    assert.equal(reports.body.riderReports.length, 1);
  });

  it('ends the trip, which then shows as arrived and takes no more positions', async () => {
    assert.equal((await call('POST', `/driver/runs/${RUN}/end`, { token: driverToken })).status, 200);
    const live = await call('GET', `/runs/${RUN}/live`, { token: riderToken });
    assert.equal(live.body.status, 'completed');
    assert.equal(live.body.live.statusLabel, 'Arrived');
    const late = await emitAck(driverSock, 'driver:ping', ping(0.3, 50, 600));
    assert.equal(late.status, 409);
    const history = await call('GET', `/runs/${RUN}/pings`, { token: riderToken });
    assert.ok(history.body.pings.length >= 12);
  });
});

describe('admin: assignments, buses, drivers and days', () => {
  let admin;
  before(async () => { admin = await login('admin'); });

  it('re-assigns a driver, records the change and tells the new driver', async () => {
    const runs = (await call('GET', '/admin/overview?date=2026-10-08', { token: admin })).body.runs;
    const run = runs.find((r) => r.id === 30);
    const drivers = (await call('GET', '/admin/drivers', { token: admin })).body.drivers;
    const newDriver = drivers.find((d) => d.id !== run.driver.id);
    const before = (await pool.query('select count(*)::int as n from assignment_changes')).rows[0].n;

    const sock = await connect(await login(newDriver.username));
    const event = once(sock, 'assignment:changed');
    const r = await call('PATCH', '/admin/runs/30/assignment', { token: admin, body: { driverId: newDriver.id, reason: 'Test swap' } });
    assert.equal(r.status, 200);
    assert.equal((await event).newDriverId, newDriver.id);
    const after = (await pool.query('select count(*)::int as n from assignment_changes')).rows[0].n;
    assert.equal(after, before + 1);
    assert.equal((await call('PATCH', '/admin/runs/30/assignment', { token: admin, body: { driverId: newDriver.id } })).status, 400);
  });

  it('refuses to re-assign a trip that has started, or to use a user who is not a driver, or a bus in maintenance', async () => {
    assert.equal((await call('PATCH', `/admin/runs/${RUN}/assignment`, { token: admin, body: { driverId: 3 } })).status, 409);
    assert.equal((await call('PATCH', '/admin/runs/30/assignment', { token: admin, body: { driverId: 6 } })).status, 400);
    const bus = (await call('PATCH', '/admin/buses/3', { token: admin, body: { status: 'maintenance' } }));
    assert.equal(bus.status, 200);
    assert.equal((await call('PATCH', '/admin/runs/30/assignment', { token: admin, body: { busId: 3 } })).status, 409);
    await call('PATCH', '/admin/buses/3', { token: admin, body: { status: 'active' } });
  });

  it('refuses to give a driver two overlapping trips', async () => {
    await pool.query(`insert into trips (code, label, route_id, direction, scheduled_time) values ('extra_test', 'Extra', 1, 'outbound', '13:50')`);
    await pool.query(`insert into trip_runs (trip_id, run_date, status) select id, '2026-10-08', 'scheduled' from trips where code = 'extra_test'`);
    const extra = (await pool.query(`select r.id from trip_runs r join trips t on t.id = r.trip_id where t.code = 'extra_test'`)).rows[0].id;
    const r = await call('PATCH', `/admin/runs/${extra}/assignment`, { token: admin, body: { driverId: 2 } });
    assert.equal(r.status, 409);
    assert.match(r.body.error, /overlapping/);
    await pool.query('delete from trip_runs where id = $1', [extra]);
    await pool.query(`delete from trips where code = 'extra_test'`);
  });

  it('blocks a driver from starting a trip whose bus is in maintenance', async () => {
    const run = (await call('GET', '/runs/29/live', { token: admin })).body;
    await call('PATCH', `/admin/buses/${run.bus.id}`, { token: admin, body: { status: 'maintenance' } });
    const drv = await login((await pool.query('select username from users where id = $1', [run.driver.id])).rows[0].username);
    assert.equal((await call('POST', '/driver/runs/29/start', { token: drv })).status, 409);
    await call('PATCH', `/admin/buses/${run.bus.id}`, { token: admin, body: { status: 'active' } });
  });

  it('cancels a trip once, and creates the runs of a new day (not on Friday)', async () => {
    assert.equal((await call('POST', '/admin/runs/30/cancel', { token: admin })).status, 200);
    assert.equal((await call('POST', '/admin/runs/30/cancel', { token: admin })).status, 409);
    assert.equal((await call('POST', '/admin/runs/generate', { token: admin, body: { date: '2026-10-09' } })).status, 400);
    assert.equal((await call('POST', '/admin/runs/generate', { token: admin, body: { date: '2026-10-10' } })).body.created, 5);
    assert.equal((await call('POST', '/admin/runs/generate', { token: admin, body: { date: '2026-10-10' } })).body.created, 0);
    const day = await call('GET', '/admin/overview?date=2026-10-10', { token: admin });
    assert.equal(day.body.unassigned, 5);
  });

  it('adds a driver with a login, adds a bus, and changes what riders can see', async () => {
    const d = await call('POST', '/admin/drivers', { token: admin, body: { name: 'New Driver', username: 'driver9', password: 'longenough1', phone: '+20-000-000-0099' } });
    assert.equal(d.status, 201);
    assert.equal((await call('POST', '/auth/login', { body: { username: 'driver9', password: 'longenough1' } })).status, 200);
    assert.equal((await call('POST', '/admin/drivers', { token: admin, body: { name: 'Dup', username: 'driver9', password: 'longenough1' } })).status, 409);
    assert.equal((await call('POST', '/admin/drivers', { token: admin, body: { name: 'Short', username: 'x1', password: '123' } })).status, 400);
    assert.equal(d.body.phoneConsent, false);
    // The admin's approval alone does not show the number: the new driver has not agreed yet
    const shared = await call('PATCH', `/admin/drivers/${d.body.id}`, { token: admin, body: { sharesPhone: true, phone: '+20-000-000-0098' } });
    assert.deepEqual([shared.body.sharesPhone, shared.body.phoneConsent, shared.body.phone], [true, false, '+20-000-000-0098']);
    const agreed = await call('PATCH', '/driver/profile', { token: await login2('driver9', 'longenough1'), body: { phoneConsent: true } });
    assert.deepEqual([agreed.body.phoneConsent, agreed.body.phoneApproved], [true, true]);
    assert.equal((await call('GET', '/admin/drivers', { token: admin })).body.drivers.find((x) => x.id === d.body.id).phoneConsent, true);
    const bus = await call('POST', '/admin/buses', { token: admin, body: { busNumber: '99', plate: 'TEST-099', capacity: 40, deviceId: 'phone_bus_99' } });
    assert.equal(bus.status, 201);
    const edited = await call('PATCH', `/admin/buses/${bus.body.id}`, { token: admin, body: { capacity: 45, plate: 'TEST-199' } });
    assert.deepEqual([edited.body.capacity, edited.body.plate], [45, 'TEST-199']);
    assert.ok((await call('GET', '/admin/buses', { token: admin })).body.buses.some((x) => x.plate === 'TEST-199'));
  });
});

describe('rider alerts', () => {
  it('creates, updates, lists and deletes an alert, and validates the input', async () => {
    const rider = await login('student01');   // already has an alert on trip 28 in the data, none on trip 29
    const a = await call('POST', '/alerts', { token: rider, body: { runId: 29, stopId: 13, minutesBefore: 5 } });
    assert.equal(a.status, 201);
    const again = await call('POST', '/alerts', { token: rider, body: { runId: 29, stopId: 13, minutesBefore: 10 } });
    assert.equal(again.body.updated, true);
    assert.equal((await call('POST', '/alerts', { token: rider, body: { runId: 29, stopId: 13, minutesBefore: 3 } })).status, 400);
    assert.equal((await call('POST', '/alerts', { token: rider, body: { runId: 29, stopId: 999, minutesBefore: 5 } })).status, 400);
    assert.equal((await call('POST', '/alerts', { token: rider, body: { runId: 26, stopId: 13, minutesBefore: 5 } })).status, 409);
    const list = (await call('GET', '/alerts', { token: rider })).body.alerts;
    assert.equal(list.length, 2);                                   // the one from the data and the new one
    assert.equal(list.find((x) => x.id === a.body.id).minutesBefore, 10);
    assert.equal((await call('DELETE', `/alerts/${a.body.id}`, { token: rider })).status, 200);
    assert.equal((await call('DELETE', `/alerts/${a.body.id}`, { token: rider })).status, 404);
  });
});

describe('lines and timetable changes', () => {
  let admin; let rider;
  before(async () => { admin = await login('admin'); rider = await login('student01'); });

  it('lists the lines, gives one line by id, and filters the timetable by line', async () => {
    const lines = (await call('GET', '/routes', { token: rider })).body.routes;
    assert.equal(lines.length, 1);
    assert.equal(lines[0].stopCount, 13);
    const one = await call('GET', `/route?id=${lines[0].id}`, { token: rider });
    assert.equal(one.body.stops.length, 13);
    assert.equal((await call('GET', '/route?id=999', { token: rider })).status, 404);
    assert.equal((await call('GET', `/timetable?routeId=${lines[0].id}`, { token: rider })).body.runs.length, 5);
    assert.equal((await call('GET', '/timetable?routeId=999', { token: rider })).body.runs.length, 0);
    assert.ok((await call('GET', '/timetable', { token: rider })).body.runs.every((r) => r.routeId === lines[0].id));
  });

  it('moves a trip to a new time for a date range only, shows the usual time, and goes back when removed', async () => {
    const trips = (await call('GET', '/admin/trips', { token: admin })).body.trips;
    const late = trips.find((t) => t.scheduledTime === '17:30');
    const body = { tripId: late.id, newTime: '18:00', fromDate: '2026-10-08', toDate: '2026-10-10', reason: 'Midterms' };
    assert.equal((await call('POST', '/admin/schedule-changes', { token: rider, body })).status, 403);
    const made = await call('POST', '/admin/schedule-changes', { token: admin, body });
    assert.equal(made.status, 201);
    assert.equal(made.body.usualTime, '17:30');
    assert.equal(made.body.newTime, '18:00');

    const todayRun = (await call('GET', '/timetable', { token: rider })).body.runs.find((r) => r.tripCode === late.code);
    assert.equal(todayRun.scheduledTime, '18:00');
    assert.deepEqual(todayRun.timeChange, { usualTime: '17:30', reason: 'Midterms' });
    const before = (await call('GET', '/timetable?date=2026-10-07', { token: rider })).body.runs.find((r) => r.tripCode === late.code);
    assert.equal(before.scheduledTime, '17:30');             // the day before the period keeps the usual time
    assert.equal(before.timeChange, undefined);
    const live = await call('GET', `/runs/${todayRun.id}/live`, { token: rider });
    assert.equal(live.body.scheduledTime, '18:00');

    const listed = (await call('GET', '/admin/schedule-changes', { token: admin })).body.changes;
    assert.equal(listed.length, 1);
    assert.equal((await call('DELETE', `/admin/schedule-changes/${made.body.id}`, { token: admin })).status, 200);
    assert.equal((await call('DELETE', `/admin/schedule-changes/${made.body.id}`, { token: admin })).status, 404);
    const back = (await call('GET', '/timetable', { token: rider })).body.runs.find((r) => r.tripCode === late.code);
    assert.equal(back.scheduledTime, '17:30');
  });

  it('refuses a wrong time, reversed dates, a period that has ended, and the usual time', async () => {
    const trip = (await call('GET', '/admin/trips', { token: admin })).body.trips[0];
    const post = (b) => call('POST', '/admin/schedule-changes', { token: admin, body: { tripId: trip.id, newTime: '08:15', fromDate: '2026-10-10', toDate: '2026-10-12', ...b } });
    assert.equal((await post({ newTime: '8:15' })).status, 400);
    assert.equal((await post({ newTime: '25:00' })).status, 400);
    assert.equal((await post({ fromDate: '2026-10-12', toDate: '2026-10-10' })).status, 400);
    assert.equal((await post({ fromDate: '2026-10-01', toDate: '2026-10-02' })).status, 400);
    assert.equal((await post({ newTime: trip.scheduledTime })).status, 400);
    assert.equal((await post({ tripId: 999 })).status, 404);
  });
});

describe('seat availability, next shuttle and announcements', () => {
  let admin; let rider;
  before(async () => { admin = await login('admin'); rider = await login('student01'); });

  it('lets the driver of a trip in progress report the seats, which riders then see', async () => {
    const { rows: [run] } = await pool.query(
      `select r.id, u.username from trip_runs r join trips t on t.id = r.trip_id join users u on u.id = r.driver_id
        where r.run_date = '2026-10-08' and r.status = 'scheduled' order by t.scheduled_time desc limit 1`);
    const drv = await login(run.username);
    assert.equal((await call('POST', `/driver/runs/${run.id}/occupancy`, { token: drv, body: { level: 'few' } })).status, 409); // not started
    assert.equal((await call('POST', `/driver/runs/${run.id}/start`, { token: drv })).status, 200);
    assert.equal((await call('POST', `/driver/runs/${run.id}/occupancy`, { token: drv, body: { level: 'lots' } })).status, 400);
    assert.equal((await call('POST', `/driver/runs/${run.id}/occupancy`, { token: rider, body: { level: 'few' } })).status, 403);
    const other = (await pool.query(`select username from users where role = 'driver' and username <> $1 limit 1`, [run.username])).rows[0];
    assert.equal((await call('POST', `/driver/runs/${run.id}/occupancy`, { token: await login(other.username), body: { level: 'few' } })).status, 403);

    const ok = await call('POST', `/driver/runs/${run.id}/occupancy`, { token: drv, body: { level: 'few' } });
    assert.equal(ok.status, 200);
    const seen = (await call('GET', `/runs/${run.id}/live`, { token: rider })).body;
    assert.equal(seen.occupancy.level, 'few');
    const office = await connect(admin);
    const full = once(office, 'seats:full');
    assert.equal((await call('POST', `/driver/runs/${run.id}/occupancy`, { token: drv, body: { level: 'full' } })).status, 200);
    const told = await full;                                         // the office is told so it can send another bus
    assert.equal(told.runId, run.id);
    assert.ok(told.label && told.scheduledTime);
    assert.equal((await call('POST', `/driver/runs/${run.id}/end`, { token: drv })).status, 200);
    assert.equal((await call('GET', `/runs/${run.id}/live`, { token: rider })).body.occupancy, null); // only shown during the trip
  });

  it('gives the first shuttle of the next day with trips, skipping Friday and following timetable changes', async () => {
    const tt = (await call('GET', '/timetable', { token: rider })).body;   // Thursday 8 October
    assert.equal(tt.nextShuttles.length, 1);
    assert.equal(tt.nextShuttles[0].date, '2026-10-10');                    // Friday 9 October is skipped
    assert.equal(tt.nextShuttles[0].time, '08:00');
    const first = (await call('GET', '/admin/trips', { token: admin })).body.trips.find((t) => t.scheduledTime === '08:00');
    const ch = await call('POST', '/admin/schedule-changes', { token: admin, body: { tripId: first.id, newTime: '08:30', fromDate: '2026-10-10', toDate: '2026-10-10' } });
    assert.equal((await call('GET', '/timetable', { token: rider })).body.nextShuttles[0].time, '08:30');
    await call('DELETE', `/admin/schedule-changes/${ch.body.id}`, { token: admin });
  });

  it('shows an announcement to everyone until the office takes it down, and tells connected apps at once', async () => {
    assert.equal((await call('POST', '/admin/announcements', { token: rider, body: { message: 'Hi' } })).status, 403);
    assert.equal((await call('POST', '/admin/announcements', { token: admin, body: { message: '   ' } })).status, 400);
    assert.equal((await call('POST', '/admin/announcements', { token: admin, body: { message: 'x'.repeat(301) } })).status, 400);
    const s = await connect(rider);
    const heard = once(s, 'announcement:new');
    const made = await call('POST', '/admin/announcements', { token: admin, body: { message: 'Bus 04 is delayed by road works' } });
    assert.equal(made.status, 201);
    assert.equal((await heard).message, 'Bus 04 is delayed by road works');
    const list = (await call('GET', '/announcements', { token: rider })).body.announcements;
    assert.equal(list[0].message, 'Bus 04 is delayed by road works');
    const ended = once(s, 'announcement:ended');
    assert.equal((await call('POST', `/admin/announcements/${made.body.id}/end`, { token: admin })).status, 200);
    assert.equal((await ended).id, made.body.id);
    assert.equal((await call('GET', '/announcements', { token: rider })).body.announcements.length, 0);
    assert.equal((await call('POST', `/admin/announcements/${made.body.id}/end`, { token: admin })).status, 404);
  });
});

describe('automatic daily trips, trip feedback and punctuality', () => {
  let admin; let rider;
  before(async () => { admin = await login('admin'); rider = await login('student01'); });

  it('creates a new day\'s trips from the timetable with the usual bus and driver, and none on Friday', async () => {
    const at = (iso) => {                         // a second server whose clock shows another day
      const s = createServer({ pool: createPool(), clock: () => parseLocal(iso) });   // its own pool: closing it ends that pool
      return s.listen(0).then((port) => ({ s, url: `http://127.0.0.1:${port}/api` }));
    };
    const get = async (url, path, token) => (await fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json();

    const sunday = await at('2026-10-11T07:00:00');
    const tt = await get(sunday.url, '/timetable', rider);
    assert.equal(tt.date, '2026-10-11');
    assert.equal(tt.runs.length, 5);
    for (const r of tt.runs) {
      const last = (await pool.query(
        `select bus_id, driver_id from trip_runs r join trips t on t.id = r.trip_id
          where t.code = $1 and r.run_date < '2026-10-11' and r.bus_id is not null order by r.run_date desc limit 1`, [r.tripCode])).rows[0];
      assert.equal(r.bus?.id, last.bus_id);       // the bus and driver it had the last time it ran
      assert.equal(r.driver?.id, last.driver_id);
    }
    assert.equal((await get(sunday.url, '/timetable', rider)).runs.length, 5);   // asked again: nothing doubled
    await sunday.s.close();

    const friday = await at('2026-10-16T07:00:00');
    assert.equal((await get(friday.url, '/timetable', rider)).runs.length, 0);
    await friday.s.close();
    await pool.query(`delete from trip_runs where run_date = '2026-10-11'`);
  });

  it('lets a rider rate a trip that has arrived, once, and shows it to the office', async () => {
    const done = (await pool.query(
      `select r.id from trip_runs r join trips t on t.id = r.trip_id where r.run_date = '2026-10-08' and t.scheduled_time = '08:00'`)).rows[0].id;
    const notYet = (await pool.query(`select id from trip_runs where status = 'scheduled' limit 1`)).rows[0].id;
    assert.equal((await call('POST', `/runs/${done}/feedback`, { token: rider, body: { rating: 6 } })).status, 400);
    assert.equal((await call('POST', `/runs/${notYet}/feedback`, { token: rider, body: { rating: 4 } })).status, 409);
    assert.equal((await call('POST', `/runs/${done}/feedback`, { token: admin, body: { rating: 4 } })).status, 403);
    assert.equal((await call('POST', `/runs/${done}/feedback`, { token: rider, body: { rating: 3 } })).status, 201);
    const again = await call('POST', `/runs/${done}/feedback`, { token: rider, body: { rating: 4, comment: 'Clean bus, a bit late' } });
    assert.equal(again.body.feedback.rating, 4);                    // sending again changes the rating
    assert.equal((await call('GET', `/runs/${done}/feedback`, { token: rider })).body.feedback.comment, 'Clean bus, a bit late');
    const list = (await call('GET', '/admin/feedback', { token: admin })).body.feedback;
    assert.equal(list.length, 1);
    assert.equal(list[0].rating, 4);
  });

  it('reports on-time, late and cancelled trips for the last days, with the riders\' rating', async () => {
    assert.equal((await call('GET', '/admin/punctuality?days=0', { token: rider })).status, 403);
    assert.equal((await call('GET', '/admin/punctuality?days=0', { token: admin })).status, 400);
    const rep = (await call('GET', '/admin/punctuality?days=7', { token: admin })).body;
    assert.equal(rep.from, '2026-10-02');
    assert.equal(rep.trips.length, 5);
    const t1530 = rep.trips.find((x) => x.scheduledTime === '15:30');
    assert.ok(t1530.late >= 1);                                     // 4 October: arrived 22 minutes after plan
    assert.ok(t1530.worstDelayMin >= 20);
    const t1730 = rep.trips.find((x) => x.scheduledTime === '17:30');
    assert.ok(t1730.cancelled >= 1);                                // 7 October was cancelled
    assert.equal(rep.trips.find((x) => x.scheduledTime === '08:00').averageRating, 4);
    assert.equal(rep.totals.runs, rep.totals.onTime + rep.totals.late + rep.totals.cancelled);
    assert.ok(rep.totals.onTimeRate > 0 && rep.totals.onTimeRate <= 100);
  });
});
