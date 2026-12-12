const assert = require("node:assert/strict");
const { test } = require("node:test");
const Ride = require("../dist/models/Ride").default;
const User = require("../dist/models/User").default;
const { driverDashboardService } = require("../dist/v2/services/driverDashboardService");

test("corrida ativa consulta apenas a foto da conta passageira vinculada", async (t) => {
  const passengerId = "0123456789abcdef01234567";
  const driverId = "abcdef0123456789abcdef01";
  const photo = "https://example.invalid/photo.jpg";
  let ride = { _id: "ride-1", status: "ongoing", passengerId, rider: { id: passengerId } };
  let queries = 0;
  t.mock.method(Ride, "findOne", (query) => {
    assert.deepEqual(query, { "driver.id": driverId, status: { $in: ["accepted", "ongoing"] } });
    return { sort: () => ({ lean: async () => ride }) };
  });
  t.mock.method(User, "findOne", (query) => {
    queries++;
    assert.deepEqual(query, { _id: passengerId, role: "passenger" });
    return { select: (selection) => {
      assert.equal(selection, "profilePhoto");
      return { lean: async () => ({ profilePhoto: photo }) };
    }};
  });
  let result = await driverDashboardService.getCurrentRide(driverId);
  assert.equal(result.ride.passenger.profilePhotoUrl, photo);
  assert.equal(result.ride.passenger.phone, null);
  assert.equal(queries, 1);
  ride = { ...ride, rider: { id: "abcdef0123456789abcdef02" } };
  result = await driverDashboardService.getCurrentRide(driverId);
  assert.equal(result.ride.passenger.profilePhotoUrl, null);
  assert.equal(queries, 1);
  ride = null;
  assert.equal((await driverDashboardService.getCurrentRide(driverId)).ride, null);
  assert.equal(queries, 1);
});
