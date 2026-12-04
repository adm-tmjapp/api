import DriverDocument from "../../models/DriverDocument";

type Status = "APPROVED" | "REJECTED";
const labels: Record<string, string> = {
  CNH: "CNH", CRLV: "CRLV", CPF: "CPF", RG: "RG",
  SELFIE: "selfie", RESIDENCE_PROOF: "comprovante de residência",
  CRIMINAL_RECORD: "certidão de antecedentes", OUTRO: "documento",
};

export function documentDecision(payload: {
  documentId: string; documentType: string; status: Status; reviewedAt: Date;
}) {
  const reviewedAt = payload.reviewedAt.toISOString();
  const title = payload.status === "APPROVED" ? "Documento aprovado" : "Documento rejeitado";
  const label = labels[payload.documentType] || "documento";
  return {
    id: [payload.documentId, payload.status, reviewedAt].join(":"),
    documentId: payload.documentId, documentType: payload.documentType,
    status: payload.status, reviewedAt, title,
    body: payload.status === "APPROVED"
      ? `Seu documento (${label}) foi aprovado.`
      : `Seu documento (${label}) foi rejeitado. Veja os detalhes no aplicativo.`,
  };
}

export async function listDriverDocumentDecisions(driverUserId: string) {
  const docs = await DriverDocument.find({
    user: driverUserId, status: { $in: ["APPROVED", "REJECTED"] },
    reviewedAt: { $type: "date" },
  }).select("_id type status reviewedAt")
    .sort({ reviewedAt: -1, _id: -1 }).limit(30).lean();

  return docs.flatMap(doc => doc.reviewedAt instanceof Date &&
    !Number.isNaN(doc.reviewedAt.getTime()) &&
    (doc.status === "APPROVED" || doc.status === "REJECTED")
    ? [documentDecision({
        documentId: String(doc._id), documentType: doc.type,
        status: doc.status, reviewedAt: doc.reviewedAt,
      })]
    : []);
}
