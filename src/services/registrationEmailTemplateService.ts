import mongoose from "mongoose";
import Audit from "../models/AdminAuditLog";
import Template from "../models/RegistrationEmailTemplate";
import { RegistrationRole } from "../models/RegistrationPolicy";
import { RegistrationError } from "./registrationService";

const defaults = {
  subject: "Seu convite para o TMJ {{perfil}}",
  body: "Olá, {{nome}}!\n\nVocê recebeu um convite para a primeira rodada do TMJ {{perfil}}. Escolha a versão para o seu celular:\n\n{{links_lojas}}\n\nDepois de instalar, abra o app, toque em Criar conta e informe:\n\n{{codigo}}\n\nSeu código é pessoal, funciona uma vez e vale até {{validade}}.\n\nEquipe TMJ",
};

const variables = /\{\{([a-z_]+)\}\}/g;
const required = ["links_lojas", "codigo", "validade"] as const;
const allowed = new Set(["nome", "perfil", ...required]);
type Part = { kind: "text" | "code"; value: string } | { kind: "stores" };
type Input = { subject?: unknown; body?: unknown };

function invalid(message: string): never {
  throw new RegistrationError(400, "INVALID_EMAIL_TEMPLATE", message);
}

function validate(input: Input) {
  if (typeof input.subject !== "string" || typeof input.body !== "string") {
    invalid("Preencha o assunto e a mensagem.");
  }
  const subject = input.subject.trim();
  const body = input.body.replace(/\r\n?/g, "\n").trim();
  if (!subject || subject.length > 160 || /[\u0000-\u001f\u007f]/.test(subject)) {
    invalid("O assunto deve ter de 1 a 160 caracteres, em uma linha.");
  }
  if (!body || body.length > 4000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) {
    invalid("A mensagem deve ter de 1 a 4.000 caracteres válidos.");
  }
  for (const [isSubject, text] of [[true, subject], [false, body]] as const) {
    for (const [, key] of text.matchAll(variables)) {
      if (!allowed.has(key) || (isSubject && key !== "perfil" && key !== "nome")) {
        invalid("Use apenas as variáveis indicadas para este campo.");
      }
    }
    if (/\{\{|\}\}/.test(text.replace(variables, ""))) invalid("Há uma variável com formato inválido.");
  }
  for (const key of required) {
    if (body.split("{{" + key + "}}").length !== 2) {
      invalid("Inclua uma vez cada uma: {{links_lojas}}, {{codigo}} e {{validade}}.");
    }
  }
  return { subject, body };
}

function storeUrl(value: string | undefined, platform: "android" | "ios") {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
    if (platform === "android") {
      const id = url.searchParams.get("id");
      if (url.hostname !== "play.google.com" || !/^\/store\/apps\/details\/?$/.test(url.pathname) ||
          url.searchParams.getAll("id").length !== 1 || !id || !/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/.test(id)) return null;
      return "https://play.google.com/store/apps/details?id=" + encodeURIComponent(id);
    }
    if (url.hostname !== "apps.apple.com" || !/^\/(?:[a-z]{2}\/)?app\/(?:[a-z0-9-]+\/)?id[0-9]+\/?$/i.test(url.pathname)) return null;
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

function links(role: RegistrationRole) {
  const prefix = role === "driver" ? "DRIVER" : "PASSENGER";
  return [
    { platform: "android" as const, label: "Android · Google Play", url: storeUrl(process.env["TMJ_" + prefix + "_GOOGLE_PLAY_URL"], "android") },
    { platform: "ios" as const, label: "iPhone · App Store", url: storeUrl(process.env["TMJ_" + prefix + "_APP_STORE_URL"], "ios") },
  ];
}

export async function readEmailTemplate(role: RegistrationRole) {
  const saved = await Template.findById(role).lean();
  return {
    role,
    subject: saved?.subject ?? defaults.subject, body: saved?.body ?? defaults.body,
    revision: saved?.revision ?? 0, updatedAt: saved?.updatedAt ?? null,
    stores: links(role),
  };
}

export async function saveEmailTemplate(role: RegistrationRole, input: Input & { revision?: unknown }, adminId: string) {
  const text = validate(input);
  const { revision } = input;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) invalid("Versão do modelo inválida.");
  const conflict = () => new RegistrationError(409, "EMAIL_TEMPLATE_CHANGED", "Este modelo já mudou. Recarregue antes de salvar.");
  // Initialize the collection outside a transaction for MongoDB first use.
  await Template.init();
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(async () => {
      const existing = await Template.findById(role).session(session).lean();
      if ((existing?.revision ?? 0) !== revision) throw conflict();
      if (existing?.subject === text.subject && existing.body === text.body) {
        return { role, ...text, revision, updatedAt: existing.updatedAt, stores: links(role) };
      }
      const updatedAt = new Date();
      const next = revision + 1;
      await Template.updateOne({ _id: role }, {
        $set: { ...text, revision: next, updatedAt, updatedBy: adminId },
      }, { upsert: true, session, runValidators: true });
      await Audit.create([{
        adminUserId: adminId, action: "registration.email_template.saved", targetType: "registration",
        targetId: role, details: { revision: next },
      }], { session });
      return { role, ...text, revision: next, updatedAt, stores: links(role) };
    });
  } catch (error) {
    if ((error as { code?: unknown })?.code === 11000) throw conflict();
    throw error;
  } finally {
    await session.endSession();
  }
}

export function previewEmailTemplate(role: RegistrationRole, input: Input) {
  const text = validate(input);
  const sample: Record<string, string> = {
    nome: role === "driver" ? "Marcos" : "Ana", perfil: role === "driver" ? "Motorista" : "Passageiro",
    codigo: "TMJ-EXEMPLO", validade: new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Recife", dateStyle: "short", timeStyle: "short",
    }).format(new Date(Date.now() + 7 * 86400000)),
  };
  return { ...renderEmailTemplate(text, sample), stores: links(role), sample: true };
}

export function renderEmailTemplate(text: { subject: string; body: string }, sample: Record<string, string>) {
  const parts: Part[] = [];
  let offset = 0;
  for (const token of text.body.matchAll(variables)) {
    const index = token.index ?? offset;
    if (index > offset) parts.push({ kind: "text", value: text.body.slice(offset, index) });
    const key = token[1];
    if (key === "links_lojas") parts.push({ kind: "stores" });
    else parts.push({ kind: key === "codigo" ? "code" : "text", value: sample[key] });
    offset = index + token[0].length;
  }
  if (offset < text.body.length) parts.push({ kind: "text", value: text.body.slice(offset) });
  return { subject: text.subject.replace(variables, (_match, key) => sample[key]), parts };
}
