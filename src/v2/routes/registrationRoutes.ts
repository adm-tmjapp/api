import { Router, Request, Response } from "express";
import {
  isRegistrationRole, issueRegistrationInvites, listRegistrationInvites,
  registrationPolicy, RegistrationError, requireRegistrationAdmin,
  revokeRegistrationInvite, updateRegistrationPolicy,
} from "../../services/registrationService";
import { RegistrationRole } from "../../models/RegistrationPolicy";

function handle<T>(action: (req: Request, role: RegistrationRole) => Promise<T>, status = 200) {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try {
      if (!isRegistrationRole(req.params.role)) {
        throw new RegistrationError(400, "INVALID_ROLE", "Perfil de cadastro inválido.");
      }
      const data = await action(req, req.params.role);
      return res.status(status).json({ success: true, data });
    } catch (error) {
      if (error instanceof RegistrationError) {
        return res.status(error.status).json({ success: false, code: error.code, message: error.message });
      }
      console.error("[registration] request failed", { errorType: (error as Error)?.name });
      return res.status(503).json({ success: false, message: "Cadastro temporariamente indisponível." });
    }
  };
}

export const publicRegistrationRoutes = Router();
publicRegistrationRoutes.get("/:role", handle(async (_req, role) => {
  const { mode } = await registrationPolicy(role);
  return { role, mode };
}));

// Mounted only under the authenticated admin router. Verify current DB role/status as well.
export const adminRegistrationRoutes = Router();
adminRegistrationRoutes.get("/:role", handle(async (req, role) => {
  await requireRegistrationAdmin(req.user?.id);
  return registrationPolicy(role);
}));
adminRegistrationRoutes.put("/:role", handle(async (req, role) => {
  const adminId = await requireRegistrationAdmin(req.user?.id);
  return updateRegistrationPolicy(role, req.body?.mode, req.body?.revision, adminId);
}));
adminRegistrationRoutes.get("/:role/invites", handle(async (req, role) => {
  await requireRegistrationAdmin(req.user?.id);
  return listRegistrationInvites(role);
}));
adminRegistrationRoutes.post("/:role/invites", handle(async (req, role) => {
  const adminId = await requireRegistrationAdmin(req.user?.id);
  return issueRegistrationInvites(role, req.body?.quantity, adminId);
}, 201));
adminRegistrationRoutes.delete("/:role/invites/:inviteId", handle(async (req, role) => {
  const adminId = await requireRegistrationAdmin(req.user?.id);
  await revokeRegistrationInvite(role, String(req.params.inviteId), adminId);
  return { revoked: true };
}));
