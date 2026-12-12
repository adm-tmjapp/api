const assert = require("node:assert/strict");
const { test } = require("node:test");
const Vehicle = require("../dist/models/Vehicle").default;
const Ride = require("../dist/models/Ride").default;
const { snapshotAssignedVehicle, getAssignedVehicle } = require("../dist/v2/services/assignedVehicle");
const fakeVehicle = {
  status: "APPROVED", manufacturer: " Marca Teste ", modelName: " Modelo Teste ",
  vehiclePlate: "TAG0A00", year: "2024", color: "Preta", vehicleType: "carro",
  renavam: "não publicável", documents: ["não publicável"], userId: "não publicável"
};

test("snapshot público não reaproveita metadados privados nem o tipo de serviço", () => {
  const snapshot = snapshotAssignedVehicle(fakeVehicle);
  assert.deepEqual(snapshot, {manufacturer:"Marca Teste",model:"Modelo Teste",plate:"TAG0A00",year:"2024",color:"Preta",type:"carro"});
  const ride = new Ride({assignedVehicle:snapshot, vehicle:{type:"categoria"}});
  assert.equal(ride.toObject().assignedVehicle.model, "Modelo Teste");
  assert.equal(ride.toObject().vehicle.type, "categoria");
  fakeVehicle.modelName = "Alteração posterior";
  assert.equal(ride.toObject().assignedVehicle.model, "Modelo Teste");
  fakeVehicle.modelName = " Modelo Teste ";
  for (const overrides of [{activationStatus:"BLOCKED"}, {documentationStatus:"REJECTED"}, {status:"PENDING"}, {vehiclePlate:""}])
    assert.equal(snapshotAssignedVehicle({...fakeVehicle,...overrides}),null);
  assert.equal(new Ride().toObject().assignedVehicle,null);
});

test("procura somente veículo do motorista, nunca inventa snapshot se houver ambiguidade", async t => {
  const filters=[];
  let rows=[[{...fakeVehicle,activationStatus:"ACTIVE"}], [fakeVehicle,fakeVehicle], [], [fakeVehicle]];
  t.mock.method(Vehicle, "find", filter => {
    filters.push(filter);
    return { select(fields) {
      assert.ok(!fields.includes("renavam"));
      return { limit(n) { assert.equal(n,2);return {lean: async () => rows.shift()}; } };
    } };
  });
  assert.equal((await getAssignedVehicle("fixture","tag0a00")).plate,"TAG0A00");
  assert.equal(await getAssignedVehicle("fixture","tag0a00"),null);
  assert.equal((await getAssignedVehicle("fixture","tag0a00")).plate,"TAG0A00");
  assert.deepEqual(filters,[...Array(3).fill({userId:"fixture",activationStatus:"ACTIVE"}),
    {userId:"fixture",vehiclePlate:"TAG0A00",activationStatus:{$exists:false}}]);
});
