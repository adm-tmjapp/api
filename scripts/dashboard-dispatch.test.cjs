const assert = require("node:assert/strict");
const { test } = require("node:test");

const metrics = require("../dist/v2/services/adminDashboardDispatch");
const Driver = require("../dist/models/Driver").default;
const Dispatch = require("../dist/models/RideDispatchAttempt").default;

const regions = [
  { id: "centro", label: "Centro de teste", bounds: [-35, -9, -34.9, -8.9] },
  { id: "sul", label: "Sul de teste", bounds: [-35, -9.1, -34.9, -9] }
];
const now = new Date("2026-12-10T14:00:00Z");
const start = new Date("2026-12-04T03:00:00Z");

test("limits cohort to first dispatch and matches acceptance time during observation", () => {
  const pipeline = metrics.dispatchPipeline(start, now, "rides");
  assert.deepEqual(pipeline[0], { $match: { dispatchRound: 1, startedAt: { $gte: start, $lte: now } } });
  const projected = pipeline[4].$project.elapsed.$cond[0].$and;
  assert.ok(projected.some((expr) => JSON.stringify(expr).includes("startedAt")));
  assert.ok(projected.some((expr) => JSON.stringify(expr).includes(now.toISOString())));
  assert.ok(pipeline.at(-1).$facet.durations.some((stage) => stage.$sort?._id === 1));
});

test("acceptance and cancellation share the cohort and can overlap", () => {
  const data = metrics.summarizeDispatch({ summary: [{ dispatched: 10, accepted: 8, canceled: 3 }],
    durations: [{ _id: 10, count: 2 }, { _id: 25, count: 2 }, { _id: 49, count: 3 }, { _id: 82, count: 1 }] });
  assert.deepEqual(data, { dispatched: 10, accepted: 8, canceled: 3, acceptanceRate: 80, cancellationRate: 30, p50Seconds: 25, p90Seconds: 82 });
});

test("does not confuse no cohort or no accepts with zero elapsed time", () => {
  assert.equal(metrics.summarizeDispatch().acceptanceRate, null);
  const data = metrics.summarizeDispatch({ summary: [{ dispatched: 4, accepted: 0, canceled: 2 }], durations: [] });
  assert.equal(data.acceptanceRate, 0);
  assert.equal(data.cancellationRate, 50);
  assert.equal(data.p50Seconds, null);
  assert.equal(data.p90Seconds, null);
  assert.equal(metrics.durationPercentile([{ _id: 0, count: 1 }], 0.5), 0);
});

test("accepts adjacent regions; rejects malformed, duplicate, overlapping and reversed bounds", () => {
  assert.deepEqual(metrics.parseOperationalRegions(JSON.stringify(regions)), regions);
  assert.deepEqual(metrics.parseOperationalRegions("{"), []);
  assert.deepEqual(metrics.parseOperationalRegions(JSON.stringify([...regions, { ...regions[0] }])), []);
  assert.deepEqual(metrics.parseOperationalRegions(JSON.stringify([...regions, { ...regions[0], id: "terceiro" }])), []);
  assert.deepEqual(metrics.parseOperationalRegions(JSON.stringify([{ ...regions[0], bounds: [1, 0, -1, 1] }])), []);
});

test("supply matches recent timestamps only, deduplicates accounts and returns counts, not GPS", () => {
  const pipeline = metrics.supplyPipeline(now, 120000, regions, "users");
  assert.deepEqual(pipeline[0], { $match: { isAvailable: true, lastLocationAt: { $gte: new Date("2026-12-10T13:58:00Z"), $lte: now } } });
  assert.equal(pipeline[2].$group._id, "$userId");
  assert.deepEqual(pipeline[3].$lookup.pipeline[0].$match, { role: "driver", authStatus: "ACTIVE" });
  const data = metrics.summarizeSupply([{ _id: "centro", count: 5 }, { _id: null, count: 2 }], regions, 120000);
  assert.equal(data.online, 7);
  assert.deepEqual(data.byRegion.map(({ online }) => online), [5, 0]);
  assert.equal(data.unmapped, 2);
  assert.equal(metrics.summarizeSupply([{ _id: null, count: 2 }], [], 120000).unmapped, null);
  assert.ok(!JSON.stringify(data).includes("coords"));
});

test("a failed aggregate degrades only its own metric group", async () => {
  const oldDriver = Driver.aggregate, oldDispatch = Dispatch.aggregate;
  const oldRegions = process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS;
  process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS = JSON.stringify(regions);
  try {
    Driver.aggregate = () => ({ option: () => ({ exec: async () => [{ _id: "sul", count: 2 }] }) });
    Dispatch.aggregate = () => ({ option: () => ({ exec: async () => { throw new Error("synthetic"); } }) });
    const partial = await metrics.getDashboardDispatchMetrics(start, now);
    assert.equal(partial.dispatch, null);
    assert.equal(partial.supply.online, 2);
    assert.equal(partial.supply.byRegion[1].online, 2);
  } finally {
    Driver.aggregate = oldDriver; Dispatch.aggregate = oldDispatch;
    if (oldRegions === undefined) delete process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS;
    else process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS = oldRegions;
  }
});
