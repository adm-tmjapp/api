import { Request, Response } from "express";
import mongoose from "mongoose";
import User from "../../models/User";
import { asyncHandler, AsyncRouteHandler } from "../common/asyncHandler";
import {
  LegalDocumentError, parseLegalDocumentBlocks, parseLegalDocumentPath, parseLegalDocumentRevision,
} from "../common/legalDocumentContent";
import { legalDocumentService } from "../services/legalDocumentService";

function route(handler: AsyncRouteHandler) {
  return asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof LegalDocumentError) {
        res.status(error.status).json({ message: error.message });
      } else {
        // No draft contents, database query details, or admin IDs in the public error response.
        console.error("[legal-documents] request failed", error instanceof Error ? error.name : "unknown");
        res.status(503).json({ message: "Documentos temporariamente indisponíveis." });
      }
    }
  });
}

export const requireCurrentLegalDocumentAdmin = asyncHandler(async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const id = req.user?.id;
  if (!id || req.user?.role !== "admin" || !mongoose.isObjectIdOrHexString(id)) {
    res.status(403).json({ message: "Acesso não autorizado." });
    return;
  }
  try {
    const active = await User.exists({ _id: id, role: "admin", authStatus: "ACTIVE" });
    if (!active) {
      res.status(403).json({ message: "Acesso não autorizado." });
      return;
    }
  } catch {
    res.status(503).json({ message: "Documentos temporariamente indisponíveis." });
    return;
  }
  next?.();
});

function key(req: Request) {
  return parseLegalDocumentPath(req.params.audience, req.params.kind);
}

export const legalDocumentController = {
  getPublished: route(async (req, res) => {
    res.json(await legalDocumentService.getPublished(key(req)));
  }),

  getAdmin: route(async (req, res) => {
    res.json(await legalDocumentService.getAdmin(key(req)));
  }),

  getHistoricVersion: route(async (req, res) => {
    const docKey = key(req);
    const version = Number(req.params.version);
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new LegalDocumentError(404, "Versão não encontrada.");
    }
    res.json(await legalDocumentService.getHistoricVersion(docKey, version));
  }),

  saveDraft: route(async (req, res) => {
    const docKey = key(req);
    const revision = parseLegalDocumentRevision(req.body, true);
    res.json(await legalDocumentService.saveDraft(docKey, parseLegalDocumentBlocks(req.body.blocks), revision));
  }),

  publish: route(async (req: Request, res: Response) => {
    const docKey = key(req);
    const revision = parseLegalDocumentRevision(req.body, false);
    res.json(await legalDocumentService.publish(docKey, revision, req.user!.id));
  }),
};
