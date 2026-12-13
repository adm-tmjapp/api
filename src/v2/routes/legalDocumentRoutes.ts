import { Router } from "express";
import { legalDocumentController, requireCurrentLegalDocumentAdmin } from "../controllers/legalDocumentController";

export const publicLegalDocumentRoutes = Router();
export const adminLegalDocumentRoutes = Router();

publicLegalDocumentRoutes.get("/:audience/:kind", legalDocumentController.getPublished);

// The enclosing admin V2 router verifies the signed token and role first.
adminLegalDocumentRoutes.use(requireCurrentLegalDocumentAdmin);
adminLegalDocumentRoutes.get("/:audience/:kind", legalDocumentController.getAdmin);
adminLegalDocumentRoutes.put("/:audience/:kind/draft", legalDocumentController.saveDraft);
adminLegalDocumentRoutes.post("/:audience/:kind/publish", legalDocumentController.publish);
adminLegalDocumentRoutes.get("/:audience/:kind/versions/:version", legalDocumentController.getHistoricVersion);
