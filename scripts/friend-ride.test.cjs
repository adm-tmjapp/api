const { test } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
process.env.JWT_SECRET = "test-secret-not-used-outside-this-process";
process.env.FRIEND_RIDE_ENABLED = "true";

const driverA = "665aefa2c82a04248d679c12";
const driverB = "665aefa2c82a04248d679c13";
const passenger = "665aefa2c82a04248d679c14";
const rideId = "665aefa2c82a04248d679c15";
const friend = require("../dist/v2/services/friendRide");
const Driver = require("../dist/models/Driver").default;
const Ride = require("../dist/models/Ride").default;
const User = require("../dist/models/User").default;
const Attempt = require("../dist/models/RideDispatchAttempt").default;
const { driverDeviceTokenService } = require("../dist/v2/services/driverDeviceTokenService");
// The suite never initializes Firebase or loads a real service credential.
const firebasePath = require.resolve("../dist/config/firebase");
require.cache[firebasePath] = { exports: {
  messaging() { throw new Error("Real notifications are forbidden in this test"); },
} };
const { driverPushService } = require("../dist/v2/services/driverPushService");
const { rideMatchingService } = require("../dist/v2/services/rideMatchingService");

test("normalizes an international number without stripping a local DDD 55", () => {
  assert.equal(friend.normalizeFriendPhone("+55 (55) 90000-0000"), "55900000000");
  assert.equal(friend.normalizeFriendPhone("(55) 90000-0000"), "55900000000");
  assert.equal(friend.normalizeFriendPhone("90000-0000"), null);
});
test("selection is bound to the passenger, time-limited and not a login token", () => {
  const ticket = friend.signFriendSelection(passenger, driverA);
  assert.equal(friend.verifyFriendSelection(passenger, ticket), driverA);
  assert.equal(friend.verifyFriendSelection(driverB, ticket), null);
  assert.throws(() => jwt.verify(ticket, process.env.JWT_SECRET));
  assert.equal(jwt.decode(ticket).exp - jwt.decode(ticket).iat, 900);
});
test("lookup publishes first name only and only with current authorization", async (t) => {
  t.mock.method(User, "find", filter => {
    assert.equal(filter.role, "driver");
    return {select: () => ({limit: () => ({lean: async () => [{_id: driverA, name: "Pessoa de Teste"}]})})};
  });
  let available = false;
  t.mock.method(Driver, "exists", async filter => {
    assert.deepEqual(filter, {userId: driverA, acceptsFriendRides: true, isAvailable: true});
    return available ? {_id: driverA} : null;
  });
  assert.equal(await friend.lookupFriendDriver(passenger, "(55) 90000-0000"), null);
  available = true;
  const selected = await friend.lookupFriendDriver(passenger, "(55) 90000-0000");
  assert.deepEqual(Object.keys(selected).sort(), ["name", "selection"]);
  assert.equal(selected.name, "Pessoa");
});
test("private offers are invisible without current authorization and expire", () => {
  const other = friend.offerVisibility(driverB);
  assert.deepEqual(friend.offerVisibility(), [{friendDriverUserId: null}]);
  assert.equal(other[1].friendDriverUserId, driverB);
  assert.ok(other[1].friendOfferUntil.$gt instanceof Date);
});
test("dispatch requests only the opted-in selected driver and never broadens on withdrawal", async (t) => {
  let eligible = true;
  t.mock.method(Ride, "findById", () => ({lean: async () => ({
    _id: rideId, status: "pending", friendDriverUserId: new mongoose.Types.ObjectId(driverA),
    pickup_location: {coordinates: {latitude: -8, longitude: -35}},
  })}));
  t.mock.method(Driver, "find", filter => {
    assert.equal(filter.userId, driverA);
    assert.equal(filter.acceptsFriendRides, true);
    assert.equal(filter.isAvailable, true);
    return {limit: () => ({lean: async () => eligible ? [{userId: driverA}] : []})};
  });
  t.mock.method(Driver, "exists", async () => ({_id: driverA}));
  t.mock.method(Ride, "updateOne", async filter => {
    assert.equal(filter.friendOfferUntil, null);
    return {modifiedCount: 1};
  });
  t.mock.method(Attempt, "countDocuments", async () => 0);
  t.mock.method(Attempt, "create", async input => {
    assert.deepEqual(input.candidateDriverUserIds, [driverA]);
    return {save: async () => {}};
  });
  t.mock.method(driverDeviceTokenService, "listActiveTokens", async ids => {
    assert.deepEqual(ids, [driverA]);
    return [{driverUserId: driverA, token: "synthetic"}];
  });
  const push = t.mock.method(driverPushService, "sendNewRideRequest", async tokens => {
    assert.deepEqual(tokens.map(item => item.driverUserId), [driverA]);
    return {notifiedDriverUserIds: [driverA]};
  });
  assert.equal((await rideMatchingService.startDispatch(rideId)).success, true);
  eligible = false;
  assert.equal((await rideMatchingService.startDispatch(rideId)).code, "FRIEND_DRIVER_UNAVAILABLE");
  assert.equal(push.mock.callCount(), 1);
});

test("rollout disabled keeps published clients compatible and never broadens a signed selection", (t) => {
  t.after(() => { process.env.FRIEND_RIDE_ENABLED = "true"; });
  const legacy = { ride_mode: "friend", preferred_driver_id: driverA };
  const signed = { ride_mode: "friend", friend_selection: "signed-selection" };
  assert.equal(friend.friendRideRequestMode(legacy), "unavailable");
  assert.equal(friend.friendRideRequestMode(signed), "friend");
  assert.equal(friend.friendRideRequestMode({}), "standard");
  delete process.env.FRIEND_RIDE_ENABLED;
  assert.equal(friend.friendRideRequestMode(legacy), "standard");
  assert.equal(friend.friendRideRequestMode(signed), "unavailable");
  assert.equal(friend.friendRideRequestMode({}), "standard");
});

test("offers cash only for an owned, unexpired friend quote", async (t) => {
  let found = true;
  t.mock.method(Ride, "exists", async (query) => {
    assert.equal(query._id, rideId);
    assert.equal(query.passengerId, passenger);
    assert.equal(query.status, "pending");
    assert.deepEqual(query.friendDriverUserId, { $ne: null });
    assert.ok(query.quoteExpiresAt.$gt instanceof Date);
    return found ? { _id: rideId } : null;
  });
  const options = await friend.friendCashPaymentOptions(passenger, rideId);
  assert.deepEqual(options.enabledMethods.map(m => m.type), ["CASH"]);
  assert.equal(options.defaultMethod, "CASH");
  assert.equal(options.allowSavedCard, false);
  found = false;
  assert.equal(await friend.friendCashPaymentOptions(passenger, rideId), null);
  assert.equal(await friend.friendCashPaymentOptions(undefined, rideId), null);
});
