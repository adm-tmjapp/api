const { test } = require("node:test");
const assert = require("node:assert/strict");
const Ride = require("../dist/models/Ride").default;
const Driver = require("../dist/models/Driver").default;
const Feedback = require("../dist/models/RideRatingFeedback").default;
const svc = require("../dist/v2/services/rideRatingFeedback");
const firebasePath = require.resolve("../dist/config/firebase");
require.cache[firebasePath] = {exports: {
  messaging() { throw new Error("No external notifications in tests"); },
}};
const { passengerAppService } = require("../dist/v2/services/passengerAppService");
const { driverDashboardService } = require("../dist/v2/services/driverDashboardService");

const author = "1".repeat(24);
const driver = "2".repeat(24);
const rideId = "3".repeat(24);
const admin = "4".repeat(24);
const error = (status, code, message) => Object.assign(new Error(message), {status, code});
function policy(t) {
  const names = ["TMJ_RATING_FEEDBACK_RETENTION_DAYS", "TMJ_RATING_FEEDBACK_SUPPORT_IDS"];
  const saved = names.map(name => process.env[name]);
  t.after(() => names.forEach((n, i) => saved[i] === undefined ? delete process.env[n] : process.env[n] = saved[i]));
  delete process.env[names[0]];
  delete process.env[names[1]];
  return () => {
    process.env[names[0]] = "7";
    process.env[names[1]] = admin;
  };
}

test("private feedback fails closed and keeps stars-only available", t => {
  const enable = policy(t);
  assert.equal(svc.prepareRatingFeedback("  ", error), null);
  assert.throws(() => svc.prepareRatingFeedback("fictício", error), {code: "COMMENT_UNAVAILABLE"});
  assert.equal(svc.mayReadRatingFeedback(admin, "admin"), false);
  enable();
  assert.equal(svc.mayReadRatingFeedback(admin, "admin"), true);
  assert.equal(svc.mayReadRatingFeedback(admin, "passenger"), false);
  assert.equal(svc.mayReadRatingFeedback(author, "admin"), false);
  assert.throws(() => svc.prepareRatingFeedback({}, error), {code: "COMMENT_INVALID"});
  assert.throws(() => svc.prepareRatingFeedback("x".repeat(501), error), {code: "COMMENT_INVALID"});
  assert.deepEqual(svc.prepareRatingFeedback("  teste  ", error), {comment: "teste", days: 7});
});

test("completed ride authorizes both directions; retries reuse the same private row", async t => {
  policy(t)();
  const fixture = {passengerId: author, driver: {id: driver}, status: "completed"};
  t.mock.method(Ride, "findById", () => ({select: () => ({lean: async () => fixture})}));
  t.mock.method(Ride, "updateOne", async () => ({matchedCount: 1}));
  t.mock.method(Ride, "findOneAndUpdate", () => ({lean: async () => fixture}));
  t.mock.method(Driver, "findOne", () => ({lean: async () => ({userId: driver})}));
  t.mock.method(Feedback, "init", async () => {});
  const rows = new Map();
  t.mock.method(Feedback, "updateOne", async (key, update) => {
    assert.equal(key.rideId.toString(), rideId);
    rows.set(key.direction, update.$set.comment);
  });
  const p = await passengerAppService.rateDriver(author, rideId, 5, "  fictício  ");
  await passengerAppService.rateDriver(author, rideId, 5, "  fictício  ");
  const d = await driverDashboardService.ratePassenger(driver, rideId, 3, "outro");
  assert.deepEqual(p, {success: true, rideId, rating: 5, commentSaved: true});
  assert.deepEqual(d, {success: true, rideId, rating: 3, commentSaved: true});
  await assert.rejects(passengerAppService.rateDriver(admin, rideId, 1, "não autorizado"), {statusCode: 403});
  await assert.rejects(driverDashboardService.ratePassenger(admin, rideId, 1, "não autorizado"), {status: 403});
  fixture.status = "ongoing";
  await assert.rejects(passengerAppService.rateDriver(author, rideId, 1, "sem conclusão"), {statusCode: 422});
  assert.deepEqual([...rows], [["passenger", "fictício"], ["driver", "outro"]]);
});

test("support read only returns the requested ride and unexpired comments", async t => {
  t.mock.method(Feedback, "find", filter => {
    assert.equal(filter.rideId.toString(), rideId);
    assert.ok(filter.expiresAt.$gt instanceof Date);
    return {select: () => ({lean: async () => [
      {direction: "driver", comment: "fictício", createdAt: "fixture", expiresAt: "not exposed"},
    ]})};
  });
  assert.deepEqual(await svc.listRatingFeedback(rideId), [
    {direction: "driver", comment: "fictício", createdAt: "fixture"},
  ]);
});

test("support endpoint denies missing, non-staff, unlisted and inactive sessions", async t => {
  policy(t)();
  const express = require("express");
  const jwt = require("jsonwebtoken");
  const User = require("../dist/models/User").default;
  const key = "synthetic-upd500-test-key";
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = key;
  t.after(() => previousSecret === undefined ? delete process.env.JWT_SECRET : process.env.JWT_SECRET = previousSecret);
  let active = false;
  t.mock.method(User, "exists", async filter => {
    assert.deepEqual(filter, {_id: admin, role: "admin", authStatus: "ACTIVE"});
    return active ? {_id: admin} : null;
  });
  let reads = 0;
  t.mock.method(Feedback, "find", () => {
    reads++;
    return {select: () => ({lean: async () => [{direction: "passenger", comment: "fictício"}]})};
  });
  const app = express();
  app.use(require("../dist/v2/routes/adminV2Routes").default);
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/rides/${rideId}/rating-feedback`;
  const asUser = (id, role) => fetch(url, {headers: {
    Authorization: "Bearer " + jwt.sign({id, role}, key),
  }});
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await asUser(admin, "driver")).status, 403);
  assert.equal((await asUser(author, "admin")).status, 403);
  assert.equal((await asUser(admin, "admin")).status, 403);
  assert.equal(reads, 0);
  active = true;
  const result = await asUser(admin, "admin");
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), {feedback: [{direction: "passenger", comment: "fictício"}]});
  assert.equal(reads, 1);
});
