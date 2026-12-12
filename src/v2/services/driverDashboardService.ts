import { prepareRatingFeedback, saveRatingFeedback } from "./rideRatingFeedback";
import mongoose from "mongoose";
import Driver from "../../models/Driver";
import Ride from "../../models/Ride";
import User from "../../models/User";
import { OnboardingService } from "../../services/onboardingService";
import { offerVisibility } from "./friendRide";
import { getAssignedVehicle } from "./assignedVehicle";

type DriverAvailability = "ONLINE" | "OFFLINE";

export type PendingRideFilters = {
  highPriority?: boolean;
  category?: "delivery" | "passenger";
  lat?: number;
  lng?: number;
  radiusKm?: number;
  limit?: number;
  offset?: number;
};

type ServiceErrorCode =
  | "DRIVER_NOT_FOUND"
  | "DRIVER_NOT_ACTIVE"
  | "INVALID_RIDE_ID"
  | "RIDE_NOT_FOUND"
  | "RIDE_NOT_AVAILABLE"
  | "DRIVER_OFFLINE"
  | "RIDE_NOT_ASSIGNED"
  | "RIDE_INVALID_STATUS"
  | "COMMENT_INVALID"
  | "COMMENT_UNAVAILABLE"
  | "RATING_INVALID";

export class ServiceError extends Error {
  status: number;

  code: ServiceErrorCode;

  constructor(status: number, code: ServiceErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const DASHBOARD_DEFAULT_LIMIT = 20;
const DASHBOARD_MAX_LIMIT = 100;
const DASHBOARD_RECENT_RIDES_LIMIT = 5;
const DAILY_GOAL_RIDES = 12;

function parseMoney(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function degreesToRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const earthRadiusKm = 6371;
  const dLat = degreesToRadians(lat2 - lat1);
  const dLng = degreesToRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(degreesToRadians(lat1)) *
      Math.cos(degreesToRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

function normalizeLimit(limit?: number): number {
  if (!limit || Number.isNaN(limit) || limit <= 0)
    return DASHBOARD_DEFAULT_LIMIT;
  return Math.min(limit, DASHBOARD_MAX_LIMIT);
}

function normalizeOffset(offset?: number): number {
  if (!offset || Number.isNaN(offset) || offset < 0) return 0;
  return offset;
}

function mapRideStatusToExternal(status?: string): string {
  if (!status) return "pending";
  return status.toLowerCase();
}

function mapAvailability(isAvailable: boolean): DriverAvailability {
  return isAvailable ? "ONLINE" : "OFFLINE";
}

function getRidePickupCoordinates(
  ride: any,
): { lat: number; lng: number } | null {
  const lat = ride?.pickup_location?.coordinates?.latitude;
  const lng = ride?.pickup_location?.coordinates?.longitude;
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  return { lat, lng };
}

function toPendingRideItem(ride: any, passengerUser?: any) {
  const pickupAddress = ride?.pickup_location?.address || "";
  const dropoffAddress = ride?.destination_location?.address || "";
  const pickupCoordinates = ride?.pickup_location?.coordinates || {};
  const dropoffCoordinates = ride?.destination_location?.coordinates || {};

  const grossAmount = parseMoney(
    ride?.fare?.total_amount ?? ride?.product?.price,
  );
  const serviceFee = parseMoney(
    ride?.fare?.breakdown?.service_fee ??
      ride?.product?.fare_breakdown?.valorTaxa,
  );

  return {
    id: String(ride?._id),
    typeLabel:
      ride?.typeLabel ||
      ride?.product?.name ||
      (ride?.category === "delivery" ? "Entrega" : "Corrida"),
    category: ride?.category || "passenger",
    highPriority: Boolean(ride?.highPriority),
    routeLabel: `${pickupAddress} -> ${dropoffAddress}`.trim(),
    distanceKm: ride?.route?.distance_km || 0,
    etaMin: ride?.route?.duration_min || 0,
    price: grossAmount,
    grossAmount,
    serviceFee,
    netAmount: Math.max(0, Number((grossAmount - serviceFee).toFixed(2))),
    paymentMethod: ride?.payment_method || "APP",
    passenger: {
      id: ride?.rider?.id || ride?.passengerId || null,
      name: ride?.rider?.name || passengerUser?.name || null,
      phone: ride?.rider?.phone_number || passengerUser?.phone || null,
      rating: ride?.rider?.rating ?? passengerUser?.rating ?? null,
      profilePhotoUrl:
        ride?.rider?.photo_url || passengerUser?.profilePhoto || null,
    },
    pickup: {
      address: pickupAddress,
      lat: pickupCoordinates.latitude || null,
      lng: pickupCoordinates.longitude || null,
    },
    dropoff: {
      address: dropoffAddress,
      lat: dropoffCoordinates.latitude || null,
      lng: dropoffCoordinates.longitude || null,
    },
  };
}

async function toCurrentRide(ride: any) {
  if (!ride) return null;
  const baseRide = toPendingRideItem(ride);
  // O cadastro v2 cria a corrida apenas com o ID do passageiro. A lista
  // pendente já busca a foto na conta; faça o mesmo na corrida atribuída,
  // sem preencher outros dados nem ampliar o escopo da consulta de corridas.
  const ownerId = String(ride.passengerId || "").trim();
  const riderId = String(ride.rider?.id || "").trim();
  const passengerId = ownerId || riderId;
  if (!baseRide.passenger.profilePhotoUrl &&
      (!ownerId || !riderId || ownerId === riderId) &&
      mongoose.Types.ObjectId.isValid(passengerId)) {
    const user = await User.findOne({ _id: passengerId, role: "passenger" })
      .select("profilePhoto")
      .lean();
    baseRide.passenger.profilePhotoUrl = user?.profilePhoto?.trim() || null;
  }
  return {
    ...baseRide,
    status: mapRideStatusToExternal(ride.status),
    acceptedAt: ride.acceptedAt || null,
    arrivedAt: ride.arrivedAt || null,
    pickedUpAt: ride.pickedUpAt || null,
    completedAt: ride.completedAt || null,
  };
}

function toRideLifecyclePayload(ride: any) {
  return {
    id: String(ride?._id),
    status: mapRideStatusToExternal(ride?.status),
    acceptedAt: ride?.acceptedAt || null,
    arrivedAt: ride?.arrivedAt || null,
    pickedUpAt: ride?.pickedUpAt || null,
    completedAt: ride?.completedAt || null,
  };
}

async function ensureDriverByUserId(userId: string) {
  const driver = await Driver.findOne({ userId });
  if (driver) return driver;

  const user = await User.findById(userId).select("role").lean();
  if (user?.role === "driver" || user?.role === "admin") {
    // A driver account can be created before the onboarding data is complete.
    // Keep the operational Driver profile available so the dashboard and
    // device-token endpoints do not fail with DRIVER_NOT_FOUND during that
    // transition. Onboarding remains the source of truth for canDrive.
    return Driver.findOneAndUpdate(
      { userId },
      {
        $setOnInsert: {
          userId,
          licenseNumber: `ADMIN-${userId.slice(-8).toUpperCase()}`,
          vehicle: {
            make: "TMJ",
            model: "Veículo de teste",
            year: new Date().getFullYear(),
            plate: `TEST-${userId.slice(-4).toUpperCase()}`,
          },
          location: {
            type: "Point",
            coordinates: [0, 0],
          },
          isAvailable: false,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
  }

  if (!driver) {
    throw new ServiceError(
      404,
      "DRIVER_NOT_FOUND",
      "Motorista não encontrado.",
    );
  }
  return null;
}

function buildBasePendingFilters(
  filters: PendingRideFilters,
): Record<string, unknown> {
  const query: Record<string, unknown> = { status: "pending" };

  if (typeof filters.highPriority === "boolean") {
    (query as any).highPriority = filters.highPriority;
  }

  if (filters.category) {
    (query as any).category = filters.category;
  }

  return query;
}

function applyRadiusFilter(items: any[], filters: PendingRideFilters): any[] {
  if (
    typeof filters.lat !== "number" ||
    typeof filters.lng !== "number" ||
    typeof filters.radiusKm !== "number"
  ) {
    return items;
  }

  return items.filter((ride) => {
    const pickup = getRidePickupCoordinates(ride);
    if (!pickup) return false;
    const distance = haversineDistanceKm(
      filters.lat!,
      filters.lng!,
      pickup.lat,
      pickup.lng,
    );
    return distance <= filters.radiusKm!;
  });
}

async function findCurrentRide(driverUserId: string): Promise<any | null> {
  return Ride.findOne({
    "driver.id": driverUserId,
    status: { $in: ["accepted", "ongoing"] },
  })
    .sort({ acceptedAt: -1, requestedAt: -1, _id: -1 })
    .lean();
}

async function ensureDriverRide(
  rideId: string,
  driverUserId: string,
): Promise<any> {
  if (!mongoose.Types.ObjectId.isValid(rideId)) {
    throw new ServiceError(400, "INVALID_RIDE_ID", "Ride ID inválido.");
  }

  const ride = await Ride.findById(rideId).select("+verificationCode").lean();
  if (!ride) {
    throw new ServiceError(404, "RIDE_NOT_FOUND", "Corrida não encontrada.");
  }

  if (String((ride as any)?.driver?.id || "") != driverUserId) {
    throw new ServiceError(
      403,
      "RIDE_NOT_ASSIGNED",
      "Essa corrida não está vinculada a este motorista.",
    );
  }

  return ride;
}

export const driverDashboardService = {
  async getPendingRides(filters: PendingRideFilters, driverUserId?: string) {
    const limit = normalizeLimit(filters.limit);
    const offset = normalizeOffset(filters.offset);
    const query = buildBasePendingFilters(filters);
    const driver = driverUserId
      ? await Driver.exists({ userId: driverUserId, acceptsFriendRides: true, isAvailable: true })
      : null;
    query.$or = offerVisibility(driver ? driverUserId : undefined);

    const rides = (await Ride.find(query)
      .sort({ requestedAt: -1, _id: -1 })
      .lean()) as any[];

    const withRadius = applyRadiusFilter(rides, filters);
    const total = withRadius.length;
    const paged = withRadius.slice(offset, offset + limit);

    const passengerIds = paged
      .map((ride) => String(ride?.rider?.id || ride?.passengerId || ""))
      .filter((id) => mongoose.Types.ObjectId.isValid(id));
    const passengers = await User.find({ _id: { $in: passengerIds } })
      .select("name phone profilePhoto")
      .lean();
    const passengerMap = new Map(
      passengers.map((passenger: any) => [String(passenger._id), passenger]),
    );

    return {
      success: true,
      items: paged.map((ride) =>
        toPendingRideItem(
          ride,
          passengerMap.get(String(ride?.rider?.id || ride?.passengerId || "")),
        ),
      ),
      total,
      limit,
      offset,
    };
  },

  async getCurrentRide(driverUserId: string) {
    const ride = await findCurrentRide(driverUserId);
    return {
      success: true,
      ride: await toCurrentRide(ride),
    };
  },

  async getDashboard(driverUserId: string, filters: PendingRideFilters) {
    const driver = await ensureDriverByUserId(driverUserId);

    const pending = await this.getPendingRides({
      ...filters,
      limit: DASHBOARD_RECENT_RIDES_LIMIT,
      offset: 0,
    }, driverUserId);

    const currentRide = await findCurrentRide(driverUserId);

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setDate(tomorrowStart.getDate() + 1);

    const todayCompleted = (await Ride.find({
      "driver.id": driverUserId,
      status: "completed",
      completedAt: { $gte: todayStart, $lt: tomorrowStart },
    }).lean()) as any[];

    const todayRides = todayCompleted.length;
    const todayGrossEarnings = Number(
      todayCompleted
        .reduce(
          (acc, ride) =>
            acc + parseMoney(ride?.fare?.total_amount ?? ride?.product?.price),
          0,
        )
        .toFixed(2),
    );
    const todayNetEarnings = Number(
      todayCompleted
        .reduce((acc, ride) => {
          const gross = parseMoney(
            ride?.fare?.total_amount ?? ride?.product?.price,
          );
          const fee = parseMoney(
            ride?.fare?.breakdown?.service_fee ??
              ride?.product?.fare_breakdown?.valorTaxa,
          );
          return acc + Math.max(0, gross - fee);
        }, 0)
        .toFixed(2),
    );
    const ratedRides = todayCompleted.filter(
      (ride) =>
        typeof ride?.driver?.rating === "number" && ride.driver.rating > 0,
    );
    const driverRating =
      ratedRides.length > 0
        ? Number(
            (
              ratedRides.reduce(
                (acc, ride) => acc + Number(ride.driver.rating),
                0,
              ) / ratedRides.length
            ).toFixed(1),
          )
        : null;
    const progressPercent = Math.min(
      100,
      Math.round((todayRides / DAILY_GOAL_RIDES) * 100),
    );

    return {
      success: true,
      availability: mapAvailability(Boolean((driver as any)?.isAvailable)),
      summary: {
        todayRides,
        todayEarnings: todayNetEarnings,
        todayGrossEarnings,
        driverRating,
        progressPercent,
      },
      pendingRides: pending.items,
      currentRide: await toCurrentRide(currentRide),
    };
  },

  async updateAvailability(
    driverUserId: string,
    availability: DriverAvailability,
  ) {
    const isAvailable = availability === "ONLINE";

    const user = await User.findById(driverUserId)
      .select("role authStatus emailVerified phoneVerified profilePhoto")
      .lean();
    if (!user || (user.role !== "driver" && user.role !== "admin")) {
      throw new ServiceError(
        404,
        "DRIVER_NOT_FOUND",
        "Motorista não encontrado.",
      );
    }

    if (isAvailable && user.role !== "admin") {
      if (user.authStatus !== "ACTIVE") {
        throw new ServiceError(
          403,
          "DRIVER_NOT_ACTIVE",
          "Seu cadastro de motorista ainda não está ativo. Conclua a validação para ficar online.",
        );
      }

      const onboarding = await OnboardingService.buildDriverOnboarding(
        user as any,
      );
      if (!onboarding.canDrive) {
        const reasons = onboarding.blockingReasons ?? [];
        const detail = reasons.length
          ? ` Pendências: ${reasons.join(", ")}.`
          : " Conclua as etapas de validação para ficar online.";
        throw new ServiceError(
          403,
          "DRIVER_NOT_ACTIVE",
          `Seu cadastro de motorista ainda não está aprovado para ficar online.${detail}`,
        );
      }
    }

    const driver = await ensureDriverByUserId(driverUserId);
    if (!driver) {
      throw new ServiceError(
        404,
        "DRIVER_NOT_FOUND",
        "Motorista não encontrado.",
      );
    }
    driver.isAvailable = isAvailable;
    await driver.save();

    return {
      success: true,
      availability: mapAvailability(Boolean((driver as any).isAvailable)),
      updatedAt: new Date().toISOString(),
    };
  },

  async acceptRide(driverUserId: string, rideId: string) {
    if (!mongoose.Types.ObjectId.isValid(rideId)) {
      throw new ServiceError(400, "INVALID_RIDE_ID", "Ride ID inválido.");
    }

    const driver = await ensureDriverByUserId(driverUserId);

    if (!(driver as any).isAvailable) {
      throw new ServiceError(
        422,
        "DRIVER_OFFLINE",
        "Motorista offline. Fique online para aceitar corridas.",
      );
    }

    const rideExists = await Ride.findById(rideId).select("_id status");
    if (!rideExists) {
      throw new ServiceError(404, "RIDE_NOT_FOUND", "Corrida não encontrada.");
    }

    const [driverUser, assignedVehicle] = await Promise.all([
      User.findById(driverUserId).select("name phone profilePhoto").lean(),
      getAssignedVehicle(driverUserId, driver?.vehicle?.plate),
    ]);

    const acceptedAt = new Date();
    const acceptedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        status: "pending",
        $and: [
          { $or: offerVisibility(driver?.acceptsFriendRides ? driverUserId : undefined) },
          { $or: [
            { "driver.id": { $exists: false } },
            { "driver.id": null },
            { "driver.id": "" },
          ] },
        ],
      },
      {
        $set: {
          status: "accepted",
          acceptedAt,
          assignedVehicle,
          "driver.id": driverUserId,
          "driver.name": (driverUser as any)?.name || undefined,
          "driver.phone_number": (driverUser as any)?.phone || undefined,
          "driver.photo_url": (driverUser as any)?.profilePhoto || undefined,
        },
      },
      { new: true },
    ).lean();

    if (!acceptedRide) {
      throw new ServiceError(
        409,
        "RIDE_NOT_AVAILABLE",
        "Corrida já aceita ou indisponível.",
      );
    }

    return {
      success: true,
      ride: {
        id: String((acceptedRide as any)._id),
        status: "accepted",
        driverId: driverUserId,
        acceptedAt:
          (acceptedRide as any).acceptedAt || acceptedAt.toISOString(),
      },
    };
  },

  async markRideArrived(driverUserId: string, rideId: string) {
    await ensureDriverByUserId(driverUserId);
    const ride = await ensureDriverRide(rideId, driverUserId);
    const currentStatus = String((ride as any).status || "").toLowerCase();

    if (currentStatus == "completed" || currentStatus == "canceled") {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "A corrida não pode ser marcada como chegada no estado atual.",
      );
    }

    if ((ride as any).arrivedAt) {
      return {
        success: true,
        ride: toRideLifecyclePayload(ride),
      };
    }

    const arrivedAt = new Date();
    const updatedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        "driver.id": driverUserId,
        status: "accepted",
      },
      {
        $set: {
          arrivedAt,
        },
      },
      { new: true },
    ).lean();

    if (!updatedRide) {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "A corrida precisa estar aceita para marcar chegada.",
      );
    }

    return {
      success: true,
      ride: toRideLifecyclePayload(updatedRide),
    };
  },

  async startRide(
    driverUserId: string,
    rideId: string,
    verificationCode?: string,
  ) {
    await ensureDriverByUserId(driverUserId);
    const ride = await ensureDriverRide(rideId, driverUserId);
    const currentStatus = String((ride as any).status || "").toLowerCase();

    if (currentStatus == "ongoing") {
      return {
        success: true,
        ride: toRideLifecyclePayload(ride),
      };
    }

    if (currentStatus != "accepted") {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "A corrida precisa estar aceita para iniciar.",
      );
    }

    const expectedCode = String((ride as any).verificationCode || "").trim();
    if (
      expectedCode &&
      String(verificationCode || "").trim() !== expectedCode
    ) {
      throw new ServiceError(
        422,
        "RIDE_INVALID_STATUS",
        "Código de embarque inválido. Confirme o código informado pelo passageiro.",
      );
    }

    const pickedUpAt = new Date();
    const updatedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        "driver.id": driverUserId,
        status: "accepted",
      },
      {
        $set: {
          status: "ongoing",
          pickedUpAt,
          arrivedAt: (ride as any).arrivedAt || pickedUpAt,
        },
      },
      { new: true },
    ).lean();

    if (!updatedRide) {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "Não foi possível iniciar a corrida no estado atual.",
      );
    }

    return {
      success: true,
      ride: toRideLifecyclePayload(updatedRide),
    };
  },

  async completeRide(driverUserId: string, rideId: string) {
    await ensureDriverByUserId(driverUserId);
    const ride = await ensureDriverRide(rideId, driverUserId);
    const currentStatus = String((ride as any).status || "").toLowerCase();

    if (currentStatus == "completed") {
      return {
        success: true,
        ride: toRideLifecyclePayload(ride),
      };
    }

    if (currentStatus != "ongoing") {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "A corrida precisa estar em curso para ser concluída.",
      );
    }

    const completedAt = new Date();
    const updatedRide = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        "driver.id": driverUserId,
        status: "ongoing",
      },
      {
        $set: {
          status: "completed",
          completedAt,
        },
      },
      { new: true },
    ).lean();

    if (!updatedRide) {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "Não foi possível concluir a corrida no estado atual.",
      );
    }

    return {
      success: true,
      ride: toRideLifecyclePayload(updatedRide),
    };
  },

  async ratePassenger(driverUserId: string, rideId: string, rating: unknown, comment?: unknown) {
    if (!mongoose.Types.ObjectId.isValid(rideId)) {
      throw new ServiceError(400, "INVALID_RIDE_ID", "Ride ID inválido.");
    }
    await ensureDriverByUserId(driverUserId);
    const value = Number(rating);
    if (!Number.isInteger(value) || value < 1 || value > 5) {
      throw new ServiceError(
        422,
        "RATING_INVALID",
        "A avaliação deve estar entre 1 e 5 estrelas.",
      );
    }
    const ride = await ensureDriverRide(rideId, driverUserId);
    if (String((ride as any).status || "").toLowerCase() !== "completed") {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "Só é possível avaliar uma corrida concluída.",
      );
    }

    const feedback = prepareRatingFeedback(comment, (status, code, message) =>
      new ServiceError(status, code, message));

    const updatedRide = await Ride.findOneAndUpdate(
      { _id: rideId, "driver.id": driverUserId, status: "completed" },
      { $set: { "rider.rating": value, "rider.ratedAt": new Date() } },
      { new: true },
    ).lean();
    if (!updatedRide) {
      throw new ServiceError(
        409,
        "RIDE_INVALID_STATUS",
        "Não foi possível registrar a avaliação no estado atual.",
      );
    }
    if (feedback) await saveRatingFeedback(rideId, "driver", feedback);
    return { success: true, rideId, rating: value, ...(feedback && { commentSaved: true }) };
  },
};
