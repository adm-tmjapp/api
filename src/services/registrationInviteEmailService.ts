import { createHmac, timingSafeEqual } from "node:crypto";
import mongoose from "mongoose";
import { mailTransporter, tmjMailIdentity } from "../config/mail";
import Audit from "../models/AdminAuditLog";
import Invite from "../models/RegistrationInvite";
import { RegistrationRole } from "../models/RegistrationPolicy";
import { readEmailTemplate, renderEmailTemplate } from "./registrationEmailTemplateService";
import { codeHash, RegistrationError, registrationPolicy } from "./registrationService";

type Input = { code?: unknown; name?: unknown; email?: unknown; reviewToken?: unknown };
const validRecipient = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const reviewDuration = 5 * 60 * 1000;
const expiryFormat = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "short", timeZone: "America/Recife",
});

function sendEnabled() {
  return process.env.TMJ_INVITE_EMAIL_ENABLED === "true" && !!process.env.MAIL_HOST &&
    !!process.env.MAIL_USER && !!process.env.MAIL_PASS && !!process.env.JWT_SECRET;
}

async function prepare(role: RegistrationRole, input: Input) {
  const hash = codeHash(input.code);
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const email = typeof input.email === "string" ? input.email.trim() : "";
  if (!hash || !name || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name) ||
      email.length > 254 || !validRecipient.test(email)) {
    throw new RegistrationError(400, "INVALID_INVITE_EMAIL", "Informe um código válido, nome e um único destinatário.");
  }
  const invite = await Invite.findOne({ role, codeHash: hash, usedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } }).lean();
  if (!invite) throw new RegistrationError(409, "INVITE_UNAVAILABLE", "Este convite não está disponível para este perfil.");
  if (invite.emailStatus) throw new RegistrationError(409, "INVITE_EMAIL_ALREADY_REQUESTED", "Já houve uma tentativa de envio para este convite. Confira o histórico antes de prosseguir.");
  const [template, policy] = await Promise.all([readEmailTemplate(role), registrationPolicy(role)]);
  const rendered = renderEmailTemplate(template, {
    nome: name, perfil: role === "driver" ? "Motorista" : "Passageiro",
    codigo: String(input.code).trim().toUpperCase(), validade: expiryFormat.format(invite.expiresAt) + " (Recife)",
  });
  const storesOk = template.stores.every(store => !!store.url);
  const reason = policy.mode !== "invite_only" ? "O perfil precisa estar no modo Somente por convite."
    : !storesOk ? "Configure os links oficiais de Android e iPhone deste perfil."
    : !sendEnabled() ? "O envio de convites por SMTP não está habilitado neste ambiente." : null;
  return {
    inviteId: String(invite._id), hash, revision: template.revision,
    review: { ...rendered, stores: template.stores, recipient: { name, email },
      from: tmjMailIdentity.address, replyTo: tmjMailIdentity.replyTo, canSend: !reason, reason },
  };
}

function sign(adminId: string, role: RegistrationRole, prepared: Awaited<ReturnType<typeof prepare>>, expires: number) {
  const key = process.env.JWT_SECRET;
  if (!key) return "";
  return createHmac("sha256", key).update(JSON.stringify([
    "tmj:invite-email:review:v1", adminId, role, prepared.inviteId, prepared.hash,
    prepared.revision, prepared.review, expires,
  ])).digest("hex");
}

export async function reviewInviteEmail(role: RegistrationRole, input: Input, adminId: string) {
  const prepared = await prepare(role, input);
  const expires = Date.now() + reviewDuration;
  const reviewToken = prepared.review.canSend ? expires + "." + sign(adminId, role, prepared, expires) : null;
  return { ...prepared.review, reviewToken };
}

function assertReview(role: RegistrationRole, input: Input, adminId: string, prepared: Awaited<ReturnType<typeof prepare>>) {
  const match = typeof input.reviewToken === "string" ? /^(\d{13})\.([a-f0-9]{64})$/.exec(input.reviewToken) : null;
  const expires = Number(match?.[1]);
  if (!match || expires <= Date.now() || expires > Date.now() + reviewDuration ||
      !timingSafeEqual(Buffer.from(match[2], "hex"), Buffer.from(sign(adminId, role, prepared, expires), "hex"))) {
    throw new RegistrationError(409, "INVITE_EMAIL_REVIEW_REQUIRED", "A revisão venceu ou os dados mudaram. Revise a mensagem novamente.");
  }
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char] ?? char);

function formatMessage(review: Awaited<ReturnType<typeof prepare>>["review"]) {
  const text = review.parts.map(part => part.kind === "stores"
    ? review.stores.map(store => store.label + ": " + store.url).join("\n")
    : part.value).join("");
  const html = "<div style='font:16px/1.5 Arial,sans-serif;color:#14233c;white-space:pre-wrap'>"
    + review.parts.map(part => part.kind === "stores"
      ? review.stores.map(store => '<a style="display:inline-block;background:#14233c;color:white;padding:8px 12px;margin:3px;border-radius:6px;text-decoration:none" href="' + escapeHtml(store.url ?? "") + '">' + escapeHtml(store.label) + "</a>").join(" ")
      : part.kind === "code" ? "<strong>" + escapeHtml(part.value) + "</strong>" : escapeHtml(part.value)).join("") + "</div>";
  return { text, html };
}

export async function sendInviteEmail(role: RegistrationRole, input: Input, adminId: string) {
  if (!sendEnabled()) throw new RegistrationError(503, "INVITE_EMAIL_DISABLED", "O envio de convites por e-mail não está habilitado.");
  const prepared = await prepare(role, input);
  if (!prepared.review.canSend) throw new RegistrationError(409, "INVITE_EMAIL_NOT_READY", prepared.review.reason || "Envio indisponível.");
  assertReview(role, input, adminId, prepared);
  const lock = await Invite.updateOne({
    _id: prepared.inviteId, role, codeHash: prepared.hash,
    usedAt: null, revokedAt: null, expiresAt: { $gt: new Date() }, emailStatus: null,
  }, { $set: { emailStatus: "sending", emailReservedAt: new Date(), emailRequestedBy: adminId } });
  if (!lock.modifiedCount) throw new RegistrationError(409, "INVITE_EMAIL_ALREADY_REQUESTED", "O convite mudou ou já foi solicitado para envio.");
  const destination = prepared.review.recipient;
  try {
    const result = await mailTransporter.sendMail({
      from: { name: tmjMailIdentity.name, address: prepared.review.from },
      replyTo: prepared.review.replyTo, to: { name: destination.name, address: destination.email },
      subject: prepared.review.subject, ...formatMessage(prepared.review),
    });
    if (!result.accepted?.some(address => String(address).toLowerCase() === destination.email.toLowerCase())) {
      throw new Error("SMTP_NOT_CONFIRMED");
    }
  } catch {
    await Invite.updateOne({ _id: prepared.inviteId, emailStatus: "sending" }, { $set: { emailStatus: "uncertain" } });
    throw new RegistrationError(502, "INVITE_EMAIL_UNCONFIRMED", "O envio não foi confirmado. Confira o provedor de e-mail antes de emitir outro convite.");
  }
  const session = await mongoose.startSession();
  try {
    const sentAt = new Date();
    await session.withTransaction(async () => {
      await Invite.updateOne({ _id: prepared.inviteId, emailStatus: "sending" },
        { $set: { emailStatus: "sent", emailSentAt: sentAt } }, { session });
      await Audit.create([{ adminUserId: adminId, action: "registration.invite_email.accepted",
        targetType: "registration", targetId: role,
        details: { inviteId: prepared.inviteId, templateRevision: prepared.revision },
      }], { session });
    });
    return { status: "sent", sentAt };
  } catch {
    throw new RegistrationError(502, "INVITE_EMAIL_UNCONFIRMED", "O provedor recebeu a solicitação, mas o status não pôde ser registrado. Não repita o envio.");
  } finally {
    await session.endSession();
  }
}
