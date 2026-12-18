const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");
const mongoose = require("mongoose");

const source = readFileSync(join(__dirname, "../src/v2/services/adminBackofficeService.ts"), "utf8");
const filename = "adminBackofficeService.ts";

function loadService(source, stubs) {
  const compiled = ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  });
  const module = { exports: {} };
  const allowed = new Map([
    ["mongoose", mongoose],
    ["../../services/vehicleService", stubs.VehicleService],
    ["../../models/User", stubs.User],
  ]);
  new Function("require", "module", "exports", compiled.outputText)(
    dependency => {
      if (allowed.has(dependency)) return allowed.get(dependency);
      // Other imports are unused by this test; importing the real modules could initialize providers.
      return new Proxy({}, {
        get(_target, property) {
          if (property === "__esModule") return false;
          throw new Error("Unexpected dependency: " + dependency + "." + String(property));
        },
      });
    },
    module,
    module.exports,
  );
  return module.exports.adminBackofficeService;
}

test("os IDs de veículos da fila podem voltar ao Admin para decidir o registro certo", async () => {
  const ownerId = new mongoose.Types.ObjectId();
  const first = new mongoose.Types.ObjectId();
  const second = new mongoose.Types.ObjectId();
  const changes = [];
  const pending = [
    { _id: first, userId: ownerId, status: "PENDING" },
    { _id: second, userId: ownerId, status: "PENDING" },
  ];
  const service = loadService(source, {
    User: { find: () => ({ select: () => ({ lean: async () => [{ _id: ownerId, name: "Pessoa de teste" }] }) }) },
    VehicleService: {
      listVehicles: async () => ({ vehicles: pending, total: pending.length }),
      approveVehicle: async (id) => { changes.push(["APPROVED", id]); return { status: "APPROVED" }; },
      rejectVehicle: async (id) => { changes.push(["REJECTED", id]); return { status: "REJECTED" }; },
    },
  });
  service.recordAudit = async () => {};
  const { data } = await service.listVehicles({ status: "PENDING" });
  const [a, b] = JSON.parse(JSON.stringify(data.vehicles));
  assert.deepEqual([a.id, b.id], [String(first), String(second)]);
  assert.deepEqual([a._id, b._id], [String(first), String(second)]);
  assert.equal(a.owner.id, String(ownerId));
  assert.equal((await service.approveVehicle(a.id, String(ownerId))).success, true);
  assert.equal((await service.rejectVehicle(b.id, String(ownerId))).success, true);
  await assert.rejects(service.approveVehicle("undefined", String(ownerId)), { statusCode: 422 });
  assert.deepEqual(changes, [["APPROVED", String(first)], ["REJECTED", String(second)]]);
});
