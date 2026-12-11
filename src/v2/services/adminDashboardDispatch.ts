import type { PipelineStage } from "mongoose";
import Driver from "../../models/Driver";
import Ride from "../../models/Ride";
import RideDispatchAttempt from "../../models/RideDispatchAttempt";
import User from "../../models/User";

type Region = { id: string; label: string; bounds: [number, number, number, number] };
type Summary = { dispatched: number; accepted: number; canceled: number };
type Bucket = { _id: number; count: number };
type DispatchResult = { summary: Summary[]; durations: Bucket[] };
type Count = { _id: string | null; count: number };

export function parseOperationalRegions(raw: string | undefined): Region[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value) || value.length > 20) return [];
    const regions: Region[] = [];
    for (const row of value) {
      if (!row || typeof row.id !== "string" || !/^[a-z0-9_-]{1,32}$/.test(row.id) ||
          typeof row.label !== "string" || !row.label.trim() || row.label.trim().length > 60 ||
          !Array.isArray(row.bounds) || row.bounds.length !== 4 || !row.bounds.every(Number.isFinite)) return [];
      const [w, s, e, n] = row.bounds;
      if (w < -180 || e > 180 || s < -90 || n > 90 || w >= e || s >= n) return [];
      if (regions.some(({ id, bounds: [x, y, u, v] }) => id === row.id || (w < u && e > x && s < v && n > y))) return [];
      regions.push({ id: row.id, label: row.label.trim(), bounds: [w, s, e, n] });
    }
    return regions;
  } catch {
    return [];
  }
}

export function durationPercentile(buckets: Bucket[], fraction: number): number | null {
  const count = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  if (!count) return null;
  const target = Math.ceil(count * fraction);
  let seen = 0;
  for (const bucket of buckets) {
    seen += bucket.count;
    if (seen >= target) return bucket._id;
  }
  return null;
}

export function dispatchPipeline(start: Date, end: Date, ridesCollection: string): PipelineStage[] {
  return [
    { $match: { dispatchRound: 1, startedAt: { $gte: start, $lte: end } } },
    { $project: { rideId: 1, startedAt: 1 } },
    { $lookup: { from: ridesCollection, localField: "rideId", foreignField: "_id",
      pipeline: [{ $project: { status: 1, acceptedAt: 1 } }], as: "ride" } },
    { $unwind: "$ride" },
    { $project: {
      canceled: { $eq: ["$ride.status", "canceled"] },
      elapsed: { $cond: [
        { $and: [
          { $eq: [{ $type: "$ride.acceptedAt" }, "date"] },
          { $gte: ["$ride.acceptedAt", "$startedAt"] },
          { $lte: ["$ride.acceptedAt", end] }
        ] },
        { $floor: { $divide: [{ $subtract: ["$ride.acceptedAt", "$startedAt"] }, 1000] } },
        null
      ] }
    } },
    { $facet: {
      summary: [{ $group: { _id: null, dispatched: { $sum: 1 }, accepted: { $sum: { $cond: [{ $ne: ["$elapsed", null] }, 1, 0] } }, canceled: { $sum: { $cond: ["$canceled", 1, 0] } } } }],
      durations: [{ $match: { elapsed: { $ne: null } } }, { $group: { _id: "$elapsed", count: { $sum: 1 } } }, { $sort: { _id: 1 } }]
    } }
  ];
}

export function supplyPipeline(now: Date, freshnessMs: number, regions: Region[], usersCollection: string): PipelineStage[] {
  const region = regions.length ? {
    $switch: {
      branches: regions.map(({ id, bounds: [w, s, e, n] }) => ({
        case: { $and: [
          { $isNumber: "$lng" }, { $isNumber: "$lat" },
          { $gte: ["$lng", w] }, { $lt: ["$lng", e] },
          { $gte: ["$lat", s] }, { $lt: ["$lat", n] }
        ] },
        then: { $literal: id }
      })),
      default: null
    }
  } : { $literal: null };

  return [
    { $match: { isAvailable: true, lastLocationAt: { $gte: new Date(now.valueOf() - freshnessMs), $lte: now } } },
    { $sort: { lastLocationAt: -1, _id: -1 } },
    { $group: { _id: "$userId", coords: { $first: "$location.coordinates" } } },
    { $lookup: { from: usersCollection, localField: "_id", foreignField: "_id",
      pipeline: [{ $match: { role: "driver", authStatus: "ACTIVE" } }, { $project: { _id: 1 } }],
      as: "driver" } },
    { $match: { "driver.0": { $exists: true } } },
    { $project: { lng: { $arrayElemAt: ["$coords", 0] }, lat: { $arrayElemAt: ["$coords", 1] } } },
    { $group: { _id: region, count: { $sum: 1 } } }
  ];
}

export function summarizeDispatch(result?: DispatchResult) {
  const totals = result?.summary[0] ?? { dispatched: 0, accepted: 0, canceled: 0 };
  const durationBuckets = result?.durations ?? [];
  return {
    ...totals,
    acceptanceRate: totals.dispatched ? totals.accepted * 100 / totals.dispatched : null,
    cancellationRate: totals.dispatched ? totals.canceled * 100 / totals.dispatched : null,
    p50Seconds: durationPercentile(durationBuckets, 0.5),
    p90Seconds: durationPercentile(durationBuckets, 0.9)
  };
}

export function summarizeSupply(counts: Count[], regions: Region[], freshnessMs: number) {
  const buckets = new Map(counts.map(({ _id, count }) => [_id, count]));
  return {
    online: counts.reduce((sum, { count }) => sum + count, 0),
    freshnessSeconds: Math.ceil(freshnessMs / 1000),
    regionsConfigured: regions.length > 0,
    byRegion: regions.map(({ id, label }) => ({ id, label, online: buckets.get(id) ?? 0 })),
    unmapped: regions.length ? buckets.get(null) ?? 0 : null
  };
}

export async function getDashboardDispatchMetrics(start: Date, now: Date) {
  const rawFreshness = Number(process.env.DRIVER_MATCHING_LOCATION_FRESHNESS_MS);
  const freshnessMs = Number.isFinite(rawFreshness) && rawFreshness > 0 ? rawFreshness : 120000;
  const regions = parseOperationalRegions(process.env.TMJ_DASHBOARD_OPERATIONAL_REGIONS);
  const [dispatch, supply] = await Promise.allSettled([
    RideDispatchAttempt.aggregate<DispatchResult>(dispatchPipeline(start, now, Ride.collection.name)).option({ maxTimeMS: 5000 }).exec(),
    Driver.aggregate<Count>(supplyPipeline(now, freshnessMs, regions, User.collection.name)).option({ maxTimeMS: 5000 }).exec()
  ]);

  if (dispatch.status === "rejected") console.warn("[admin.dashboard] dispatch metrics unavailable");
  if (supply.status === "rejected") console.warn("[admin.dashboard] driver availability unavailable");
  return {
    dispatch: dispatch.status === "fulfilled" ? summarizeDispatch(dispatch.value[0]) : null,
    supply: supply.status === "fulfilled" ? summarizeSupply(supply.value, regions, freshnessMs) : null
  };
}
