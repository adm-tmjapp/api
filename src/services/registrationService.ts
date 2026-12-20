import { createHash, randomBytes } from "node:crypto";
import mongoose, { ClientSession } from "mongoose";
import AdminAuditLog from "../models/AdminAuditLog";
import Invite from "../models/RegistrationInvite";
import Policy, {
  registrationModes,
  registrationRoles,
  RegistrationMode,
  RegistrationRole,
} from "../models/RegistrationPolicy";
import User from "../models/User";

export class RegistrationError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export function isRegistrationRole(value: unknown): value is RegistrationRole {
  return registrationRoles.some(role => role === value);
}

// This release exposes the routes but only QA may exercise the new registration flow.
export function isRegistrationEnabled(role: unknown): role is RegistrationRole {
  // The production image and official deploy both set NODE_ENV=production.
  // A later, explicitly approved code change must open this gate before flags can activate anything.
  if (process.env.NODE_ENV === "production") return false;
  return isRegistrationRole(role) &&
    (process.env.TMJ_REGISTRATION_INVITE_PROFILES ?? "").split(",")
      .some(profile => profile.trim() === role);
}

type InviteStatus = "available" | "used" | "revoked" | "expired";
const dateFields = ["usedAt", "revokedAt", "expiresAt"] as const;
type InviteDates = Partial<Record<(typeof dateFields)[number], Date | null>>;

export function inviteStatus(invite: InviteDates, now: Date): InviteStatus {
  if (invite.usedAt) return "used";
  if (invite.revokedAt) return "revoked";
  return invite.expiresAt && invite.expiresAt > now ? "available" : "expired";
}

export function codeHash(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return undefined;
  const normalized = value.trim().toUpperCase();
  if (!/^[A-F0-9]{24}$/.test(normalized)) return undefined;
  return createHash("sha256").update(normalized).digest("hex");
}

async function transaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => fn(session));
  } finally {
    await session.endSession();
  }
}

export async function requireRegistrationAdmin(id?: string) {
  if (!id || !mongoose.isValidObjectId(id) ||
      !(await User.exists({ _id: id, role: "admin", authStatus: "ACTIVE" }))) {
    throw new RegistrationError(403, "REGISTRATION_ADMIN_REQUIRED", "Acesso administrativo não autorizado.");
  }
  return id;
}

export async function registrationPolicy(role: RegistrationRole, session?: ClientSession) {
  const query = Policy.findById(role);
  if (session) query.session(session);
  const policy = await query.lean();
  return {
    role,
    mode: (policy?.mode ?? "paused") as RegistrationMode,
    revision: policy?.revision ?? 0,
    updatedAt: policy?.updatedAt ?? null,
  };
}

export async function updateRegistrationPolicy(
  role: RegistrationRole, mode: unknown, revision: unknown, adminId: string,
) {
  if (!registrationModes.some(value => value === mode) ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new RegistrationError(400, "INVALID_MODE", "Modo ou versão da configuração inválidos.");
  }
  try {
    return await transaction(async session => {
      const current = await registrationPolicy(role, session);
      if (current.revision !== revision) throw conflict();
      if (current.mode === mode) return current;
      const updatedAt = new Date();
      await Policy.updateOne({ _id: role }, {
        $set: { mode, updatedAt, updatedBy: adminId, revision: revision + 1 },
      }, { upsert: true, session, runValidators: true });

      await AdminAuditLog.create([{
        adminUserId: adminId, action: "registration.mode.changed",
        targetType: "registration", targetId: role,
        details: { previousMode: current.mode, mode, revision: revision + 1 },
      }], { session });
      return { role, mode, updatedAt, revision: revision + 1 };
    });
  } catch (error) {
    if ((error as { code?: unknown })?.code === 11000) throw conflict();
    throw error;
  }
}

function conflict() {
  return new RegistrationError(409, "MODE_CHANGED", "O modo já mudou. Recarregue antes de salvar.");
}
function paused() {
  return new RegistrationError(403, "REGISTRATION_PAUSED", "Novos cadastros estão pausados para este perfil.");
}
function invalidInvite() {
  return new RegistrationError(403, "INVITE_INVALID", "Convite inválido, expirado ou já usado para este perfil.");
}

export async function registerWithPolicy<T>(
  role: RegistrationRole, suppliedCode: unknown, userId: mongoose.Types.ObjectId,
  create: (session?: ClientSession) => Promise<T>,
) {
  const policy = await registrationPolicy(role);
  if (policy.mode === "paused") throw paused();
  if (policy.mode === "open") return create();

  if (!suppliedCode) {
    throw new RegistrationError(403, "INVITE_REQUIRED", "Informe seu código de convite para criar a conta.");
  }
  const hash = codeHash(suppliedCode);
  if (!hash) throw invalidInvite();

  // A failed account insert must never consume an invite.
  return transaction(async session => {
    const current = await registrationPolicy(role, session);
    if (current.mode === "paused") throw paused();
    if (current.mode === "open") return create(session);
    const now = new Date();
    const claimed = await Invite.findOneAndUpdate({
      role, codeHash: hash, expiresAt: { $gt: now }, usedAt: null, revokedAt: null,
    }, { $set: { usedAt: now, usedBy: userId } }, { session, new: true });
    if (!claimed) throw invalidInvite();
    return create(session);
  });
}

export async function listRegistrationInvites(role: RegistrationRole) {
  const now = new Date();
  const [recent, issued, used, available, revoked] = await Promise.all([
    Invite.find({ role }).select("codeSuffix createdAt expiresAt usedAt revokedAt emailStatus").sort({ createdAt: -1 }).limit(50).lean(),
    Invite.countDocuments({ role }),
    Invite.countDocuments({ role, usedAt: { $ne: null } }),
    Invite.countDocuments({ role, usedAt: null, revokedAt: null, expiresAt: { $gt: now } }),
    Invite.countDocuments({ role, revokedAt: { $ne: null } }),
  ]);
  return { issued, used, available, revoked, invites: recent.map(invite => ({
    id: String(invite._id), codeSuffix: invite.codeSuffix, createdAt: invite.createdAt,
    expiresAt: invite.expiresAt, usedAt: invite.usedAt, emailStatus: invite.emailStatus ?? null, status: inviteStatus(invite, now),
  })) };
}

export async function issueRegistrationInvites(role: RegistrationRole, quantity: unknown, adminId: string) {
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
    throw new RegistrationError(400, "INVALID_QUANTITY", "Informe uma quantidade entre 1 e 50.");
  }
  const codes = Array.from({ length: quantity }, () => randomBytes(12).toString("hex").toUpperCase());
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  await transaction(async session => {
    await Invite.insertMany(codes.map(code => ({
      role, codeHash: codeHash(code), codeSuffix: code.slice(-4), issuedBy: adminId, expiresAt,
    })), { session });
    await AdminAuditLog.create([{
      adminUserId: adminId, action: "registration.invites.issued",
      targetType: "registration", targetId: role, details: { quantity, expiresAt },
    }], { session });
  });
  return { codes, expiresAt };
}

export async function revokeRegistrationInvite(role: RegistrationRole, inviteId: string, adminId: string) {
  if (!/^[a-f0-9]{24}$/i.test(inviteId)) {
    throw new RegistrationError(400, "INVALID_INVITE_ID", "Convite inválido.");
  }
  await transaction(async session => {
    const invite = await Invite.findOneAndUpdate({
      _id: inviteId, role, usedAt: null, revokedAt: null, expiresAt: { $gt: new Date() },
    }, { $set: { revokedAt: new Date() } }, { session });
    if (!invite) throw new RegistrationError(409, "INVITE_UNAVAILABLE", "Este convite não está mais disponível.");
    await AdminAuditLog.create([{
      adminUserId: adminId, action: "registration.invite.revoked",
      targetType: "registration", targetId: role, details: { inviteId },
    }], { session });
  });
}
