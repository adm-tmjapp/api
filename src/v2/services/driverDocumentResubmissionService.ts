import mongoose from "mongoose";
import DriverDocument from "../../models/DriverDocument";
import DriverDocumentService from "../../services/driverDocumentService";

const documentItems = {
  cnhFront: { type: "CNH", side: "FRONT" },
  cnhBack: { type: "CNH", side: "BACK" },
  selfie: { type: "SELFIE" },
  residenceProof: { type: "RESIDENCE_PROOF" },
  criminalRecord: { type: "CRIMINAL_RECORD" },
} as const;

type DocumentItem = keyof typeof documentItems;

export class DriverDocumentResubmissionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function conflict() {
  return new DriverDocumentResubmissionError(
    409, "A situação deste documento mudou. Atualize a análise antes de tentar novamente.",
  );
}

function approvedMime(buffer: Buffer, allowPdf: boolean): string | undefined {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (allowPdf && buffer.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
}

export async function resubmitDriverDocument(
  userId: string | undefined,
  documentId: unknown,
  item: unknown,
  file?: Express.Multer.File,
) {
  if (!userId || !mongoose.isObjectIdOrHexString(userId)) {
    throw new DriverDocumentResubmissionError(401, "Usuário não autenticado.");
  }
  if (typeof documentId !== "string" || !mongoose.isObjectIdOrHexString(documentId) ||
      typeof item !== "string" || !Object.prototype.hasOwnProperty.call(documentItems, item)) {
    throw new DriverDocumentResubmissionError(422, "Documento inválido.");
  }

  const key = item as DocumentItem;
  const slot = { user: userId, ...documentItems[key] };
  const mime = file && Buffer.isBuffer(file.buffer) && file.size <= 5 * 1024 * 1024
    ? approvedMime(file.buffer, key !== "selfie")
    : undefined;
  if (!file || !mime) {
    throw new DriverDocumentResubmissionError(422, "Selecione um arquivo válido de até 5 MB.");
  }

  const readCurrent = () => DriverDocument.findOne(slot)
    .sort({ updatedAt: -1, createdAt: -1, _id: -1 })
    .select("_id status updatedAt")
    .lean<{ _id: mongoose.Types.ObjectId; status: string; updatedAt?: Date } | null>();

  const current = await readCurrent();
  if (!current || String(current._id) !== documentId || current.status !== "REJECTED") {
    throw conflict();
  }

  const staged = await DriverDocumentService.stageFile({ ...file, mimetype: mime }, userId);
  const stillCurrent = await readCurrent().catch(async (error: unknown) => {
    await staged.discard().catch(() => undefined);
    throw error;
  });
  if (!stillCurrent || String(stillCurrent._id) !== documentId || stillCurrent.status !== "REJECTED") {
    await staged.discard().catch(() => undefined);
    throw conflict();
  }

  // Do not remove the object on an ambiguous write error: MongoDB may have
  // committed the change and could now reference it. Definite lost races are
  // safe to clean up because this attempt staged a uniquely named object.
  const result = await DriverDocument.updateOne(
    { ...slot, _id: current._id, status: "REJECTED", updatedAt: current.updatedAt ?? { $exists: false } },
    {
      $set: { status: "PENDING", fileUrl: staged.fileUrl, filename: file.originalname },
      $unset: { rejectionReason: "", reviewedAt: "" },
    },
  );
  if (!result.matchedCount) {
    await staged.discard().catch(() => undefined);
    throw conflict();
  }
}
