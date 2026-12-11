const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { ObjectId } = mongoose.Types;
// The test exercises only dashboard reads; external messaging is disabled.
const firebasePath = require.resolve("../dist/config/firebase");
require.cache[firebasePath] = { id: firebasePath, filename: firebasePath, loaded: true, exports: { __esModule: true, default: {} } };
const { adminBackofficeService } = require("../dist/v2/services/adminBackofficeService");
const Driver = require("../dist/models/Driver").default;
const Ride = require("../dist/models/Ride").default;
const Dispatch = require("../dist/models/RideDispatchAttempt").default;
const User = require("../dist/models/User").default;

(async () => {
  const dbName = "tmj_dashboard_qa_" + new ObjectId().toString();
  await mongoose.connect("mongodb://127.0.0.1:18971/" + dbName, { autoIndex: false, serverSelectionTimeoutMS: 3000 });
  try {
    const now = Date.now();
    const when = (seconds) => new Date(now + seconds * 1000);
    const rides = Array.from({ length: 7 }, () => new ObjectId());
    await Ride.collection.insertMany([
      { _id: rides[0], status: "completed", requestedAt: when(-3600), acceptedAt: when(-3500), completedAt: when(-3000), fare: { total_amount: 52.30 } },
      { _id: rides[1], status: "canceled", requestedAt: when(-3300), acceptedAt: when(-3270), canceledAt: when(-3250) },
      { _id: rides[2], status: "pending", requestedAt: when(-2200) },
      { _id: rides[3], status: "canceled", requestedAt: when(-2400), cancellationReason: "PAYMENT_TIMEOUT" },
      { _id: rides[4], status: "completed", requestedAt: when(-2500), acceptedAt: when(-3000), completedAt: when(-2300), fare: { total_amount: 20 } },
      { _id: rides[5], status: "canceled", requestedAt: when(-900000) },
      { _id: rides[6], status: "ongoing", requestedAt: when(-700), acceptedAt: when(300) },
    ]);
    await Dispatch.collection.insertMany([
      { rideId: rides[0], dispatchRound: 1, startedAt: when(-3515) },
      { rideId: rides[0], dispatchRound: 2, startedAt: when(-3510) },
      { rideId: rides[1], dispatchRound: 1, startedAt: when(-3300) },
      { rideId: rides[2], dispatchRound: 1, startedAt: when(-2200) },
      { rideId: rides[4], dispatchRound: 1, startedAt: when(-2500) },
      { rideId: rides[5], dispatchRound: 1, startedAt: when(-900000) },
      { rideId: rides[6], dispatchRound: 1, startedAt: when(-700) }
    ]);
    const users = Array.from({ length: 7 }, () => new ObjectId());
    await User.collection.insertMany(users.map((id, i) => ({ _id: id, role: i === 6 ? "admin" : "driver", authStatus: i === 4 ? "BLOCKED" : "ACTIVE" })));
    const position = (id, seconds, coordinates, isAvailable = true) => ({ userId: id, location: { type: "Point", coordinates }, isAvailable, lastLocationAt: when(seconds) });
    await Driver.collection.insertMany([
      position(users[0], -8, [-34.96, -8.95]),
      position(users[0], -45, [-34.96, -9.05]),
      position(users[1], -8, [-34.96, -9.05]),
      position(users[2], -8, [-36, -8.95]),
      position(users[3], -140, [-34.96, -8.95]),
      position(users[4], -10, [-34.96, -8.95]),
      position(users[5], -10, [-34.96, -8.95], false),
      position(users[6], -5, [-34.96, -8.95]),
    ]);
    process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS = JSON.stringify([
      { id: "centro", label: "Centro fictício", bounds: [-35, -9, -34.9, -8.9] },
      { id: "sul", label: "Sul fictício", bounds: [-35, -9.1, -34.9, -9] },
    ]);
    const weekly = await adminBackofficeService.getDashboard("weekly");
    assert.equal(weekly.stats.totalRevenue, 72.3);
    assert.equal(weekly.dispatchMetrics.dispatch.dispatched, 5);
    assert.equal(weekly.dispatchMetrics.dispatch.accepted, 2);
    assert.equal(weekly.dispatchMetrics.dispatch.canceled, 1);
    assert.equal(weekly.dispatchMetrics.dispatch.acceptanceRate, 40);
    assert.equal(weekly.dispatchMetrics.dispatch.cancellationRate, 20);
    assert.equal(weekly.dispatchMetrics.dispatch.p50Seconds, 15);
    assert.equal(weekly.dispatchMetrics.dispatch.p90Seconds, 30);
    assert.equal(weekly.dispatchMetrics.supply.online, 3);
    assert.deepEqual(weekly.dispatchMetrics.supply.byRegion.map(({ online }) => online), [1, 1]);
    assert.equal(weekly.dispatchMetrics.supply.unmapped, 1);
    assert.ok(!JSON.stringify(weekly.dispatchMetrics).includes("-34.96"));
    delete process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS;
    const older = await adminBackofficeService.getDashboard("monthly");
    assert.equal(older.dispatchMetrics.dispatch.dispatched, 6);
    assert.equal(older.dispatchMetrics.dispatch.canceled, 2);
    assert.equal(older.dispatchMetrics.supply.online, 3);
    assert.equal(older.dispatchMetrics.supply.regionsConfigured, false);
    console.log("PASS: agregações reais no Mongo local, pontas de tempo, coorte, regiões e compatibilidade.");
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
