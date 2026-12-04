const assert=require("node:assert/strict");
const {test}=require("node:test");
const firebase = require.resolve("../dist/config/firebase");
require.cache[firebase] = { id: firebase, filename: firebase, loaded: true, exports: { default: {} } };
const Driver=require("../dist/models/Driver").default;
const User=require("../dist/models/User").default;
const Vehicle=require("../dist/models/Vehicle").default;
const Photos=require("../dist/models/VehiclePhoto").default;
const {deriveDocumentationStatus,driverVehicleProfileService}=require("../dist/v2/services/driverVehicleProfileService");
const driverId="111111111111111111111111";
const vehicleId="222222222222222222222222";

test("documentação aprovada do carro antigo não vira pendência no app; rejeição explícita não é ignorada", async t=>{
  const vehicle={_id:vehicleId, userId:driverId, status:"APPROVED", documentationStatus:"PENDING",
    activationStatus:"INACTIVE", documents:[], manufacturer:"Marca", modelName:"Modelo", vehiclePlate:"TAG0A00"};
  let activated;
  t.mock.method(Driver,"findOne",() => ({lean:async()=>null,exec:async()=>({vehicle:{plate:""},toObject:()=>({vehicle:{plate:""}}),save:async()=>{}})}));
  t.mock.method(User,"findById",()=>({select:()=>({lean:async()=>({role:"driver"})})}));
  t.mock.method(Vehicle,"find",()=>({sort:()=>({populate(){return this},lean:async()=>[vehicle]})}));
  t.mock.method(Vehicle,"findOne",filter=>{
    assert.deepEqual(filter,{_id:vehicleId,userId:driverId});
    return {populate(){return this},exec:async()=>({...vehicle,toObject:()=>vehicle})};
  });
  t.mock.method(Vehicle,"updateMany",async()=>{});
  t.mock.method(Vehicle,"findByIdAndUpdate",async(id,op)=>{activated={id,op};});
  t.mock.method(Photos,"find",()=>({sort:()=>({lean:async()=>[]})}));
  assert.equal((await driverVehicleProfileService.listVehicles(driverId)).data[0].documentationStatus,"APPROVED");
  assert.equal((await driverVehicleProfileService.activateVehicle(driverId,vehicleId)).success,true);
  assert.equal(activated.op.$set.activationStatus,"ACTIVE");
  vehicle.documentationStatus="REJECTED";
  assert.equal((await driverVehicleProfileService.listVehicles(driverId)).data[0].documentationStatus,"REJECTED");
  await assert.rejects(driverVehicleProfileService.activateVehicle(driverId,vehicleId), e=>e.code==="DOCUMENTATION_PENDING"&&e.details.documentationStatus==="REJECTED");
});
test("onboarding pessoal não libera automaticamente um veículo sem documentos suficientes",()=>{
  assert.equal(deriveDocumentationStatus({status:"PENDING",documentationStatus:"PENDING"},[]),"PENDING");
});
