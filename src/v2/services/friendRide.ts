import { createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import Driver from "../../models/Driver";
import Ride from "../../models/Ride";
import User from "../../models/User";

export function normalizeFriendPhone(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 32 || !/^[+\d ()-]+$/.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  const local = (digits.length === 12 || digits.length === 13) && digits.startsWith("55")
    ? digits.slice(2) : digits;
  return /^[1-9]\d{9,10}$/.test(local) ? local : null;
}

export function phoneVariants(phone: string) {
  const formatted = `(${phone.slice(0, 2)}) ${phone.slice(2, -4)}-${phone.slice(-4)}`;
  return [phone, `55${phone}`, `+55${phone}`, formatted, `+55 ${formatted}`];
}

function selectionKey() {
  if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is not configured");
  // A selection ticket must never work as an authentication token.
  return createHmac("sha256", process.env.JWT_SECRET).update("tmj-friend-selection-v1").digest();
}

export function signFriendSelection(passengerId: string, driverId: string) {
  return jwt.sign({ driverId }, selectionKey(), {
    subject: passengerId, audience: "tmj-friend-ride", expiresIn: "15m", algorithm: "HS256",
  });
}

export function verifyFriendSelection(passengerId: string, ticket: unknown) {
  if (typeof ticket !== "string" || ticket.length > 1024) return null;
  try {
    const payload = jwt.verify(ticket, selectionKey(), {
      subject: passengerId, audience: "tmj-friend-ride", algorithms: ["HS256"],
    });
    if (typeof payload === "object" && typeof payload.driverId === "string" &&
        /^[a-f0-9]{24}$/i.test(payload.driverId)) return payload.driverId;
  } catch {}
  return null;
}

export function friendDriverFilter(driverId: string) {
  return { userId: driverId, acceptsFriendRides: true, isAvailable: true };
}

export async function isFriendDriverAvailable(driverId: string) {
  return Boolean(await Driver.exists(friendDriverFilter(driverId)));
}

export async function lookupFriendDriver(passengerId: string, rawPhone: unknown) {
  const phone = normalizeFriendPhone(rawPhone);
  if (!phone) return null;
  const users = await User.find({ role: "driver", phone: { $in: phoneVariants(phone) } })
    .select("_id name").limit(2).lean();
  if (users.length !== 1 || !(await isFriendDriverAvailable(String(users[0]._id)))) return null;
  const driver = users[0];
  return {
    name: driver.name?.trim().split(/\s+/)[0] || "Motorista parceiro",
    selection: signFriendSelection(passengerId, String(driver._id)),
  };
}

export function offerVisibility(driverId?: string) {
  return [
    { friendDriverUserId: null },
    ...(driverId ? [{ friendDriverUserId: driverId, friendOfferUntil: { $gt: new Date() } }] : []),
  ];
}

export function friendRideRequestMode(body: Record<string, unknown> | null | undefined) {
  // Published legacy apps do not have a signed selection or the new fallback UI.
  // With the feature off, preserve the existing API contract for those apps only.
  if (body?.friend_selection != null) {
    return process.env.FRIEND_RIDE_ENABLED === "true" ? "friend" : "unavailable";
  }
  const legacyFriend = body?.ride_mode === "friend" ||
    body?.preferred_driver_id != null || body?.preferred_driver_phone != null;
  return legacyFriend && process.env.FRIEND_RIDE_ENABLED === "true" ? "unavailable" : "standard";
}

export async function friendCashPaymentOptions(passengerId?: string, rideId?: string) {
  if (process.env.FRIEND_RIDE_ENABLED !== "true" || !passengerId ||
      !rideId || !/^[a-f0-9]{24}$/i.test(rideId)) return null;

  const ride = await Ride.exists({
    _id: rideId,
    passengerId,
    status: "pending",
    friendDriverUserId: { $ne: null },
    quoteExpiresAt: { $gt: new Date() },
  });
  if (!ride) return null;
  return {
    rideId,
    enabledMethods: [{ type: "CASH", enabled: true, label: "Dinheiro", reason: null }],
    defaultMethod: "CASH",
    allowSavedCard: false,
    provider: null,
  };
}
