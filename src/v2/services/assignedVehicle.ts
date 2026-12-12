import Vehicle from "../../models/Vehicle";

export type AssignedVehicle = {
  manufacturer?: string;
  model: string;
  year?: string;
  plate: string;
  color?: string;
  type?: string;
};

export function snapshotAssignedVehicle(vehicle: {
  manufacturer?: string;
  modelName?: string;
  year?: string;
  vehiclePlate?: string;
  color?: string;
  vehicleType?: string;
  status?: string;
  documentationStatus?: string;
  activationStatus?: string;
} | null): AssignedVehicle | null {
  if (!vehicle || vehicle.activationStatus === "BLOCKED" ||
      vehicle.status === "REJECTED" || vehicle.documentationStatus === "REJECTED" ||
      !(vehicle.status === "APPROVED" || vehicle.documentationStatus === "APPROVED")) return null;
  const plate = vehicle.vehiclePlate?.trim();
  const model = vehicle.modelName?.trim();
  if (!plate || !model) return null;
  return {
    plate, model,
    manufacturer: vehicle.manufacturer?.trim() || undefined,
    year: vehicle.year?.trim() || undefined,
    color: vehicle.color?.trim() || undefined,
    type: vehicle.vehicleType?.trim() || undefined,
  };
}

export async function getAssignedVehicle(driverUserId: string, legacyPlate?: string) {
  const fields = "manufacturer modelName year vehiclePlate color vehicleType status documentationStatus activationStatus";
  const active = await Vehicle.find({ userId: driverUserId, activationStatus: "ACTIVE" })
    .select(fields).limit(2).lean();
  if (active.length) return active.length === 1 ? snapshotAssignedVehicle(active[0]) : null;

  // Older profiles identified the selection by plate. Require an owned and
  // approved vehicle record; never invent details from the vehicle category.
  const plate = legacyPlate?.trim().toUpperCase();
  if (!plate) return null;
  const candidates = await Vehicle.find({ userId: driverUserId, vehiclePlate: plate, activationStatus: { $exists: false } })
    .select(fields).limit(2).lean();
  return candidates.length === 1 ? snapshotAssignedVehicle(candidates[0]) : null;
}
