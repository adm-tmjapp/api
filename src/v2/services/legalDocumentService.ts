import { LegalDocumentHead, LegalDocumentVersion, LegalDocumentDraft, LegalDocumentVersionRef } from "../../models/LegalDocument";
import { hasPublishableLegalContent, LegalDocumentBlock, LegalDocumentError } from "../common/legalDocumentContent";

function conflict(): never {
  throw new LegalDocumentError(409, "O rascunho mudou. Atualize a tela antes de continuar.");
}

function summary(ref: LegalDocumentVersionRef) {
  return { version: ref.version, publishedAt: ref.publishedAt, publishedBy: ref.publishedBy };
}

async function findVersion(key: string, ref: LegalDocumentVersionRef, isPublic: boolean) {
  const body = await LegalDocumentVersion.findOne({ _id: ref._id, docKey: key }).select("blocks").lean();
  if (!body) throw new LegalDocumentError(503, "Versão temporariamente indisponível.");
  return isPublic
    ? { version: ref.version, publishedAt: ref.publishedAt, blocks: body.blocks }
    : { ...summary(ref), blocks: body.blocks };
}

export const legalDocumentService = {
  async getPublished(key: string) {
    const head = await LegalDocumentHead.findById(key).select("published").lean();
    return { document: head?.published ? await findVersion(key, head.published, true) : null };
  },

  async getAdmin(key: string) {
    const head = await LegalDocumentHead.findById(key).lean();
    const published = head?.published ? await findVersion(key, head.published, false) : null;
    return { draft: head?.draft ?? null, published, history: head?.history.slice().reverse().map(summary) ?? [] };
  },

  async getHistoricVersion(key: string, number: number) {
    const head = await LegalDocumentHead.findById(key).select("history").lean();
    const ref = head?.history.find((item) => item.version === number);
    if (!ref) throw new LegalDocumentError(404, "Versão não encontrada.");
    return { document: await findVersion(key, ref, false) };
  },

  async saveDraft(key: string, blocks: LegalDocumentBlock[], expectedRevision: number) {
    const head = await LegalDocumentHead.findById(key).select("revision draft.revision").lean();
    if ((head?.draft?.revision ?? 0) !== expectedRevision) return conflict();
    const draft: LegalDocumentDraft = {
      blocks,
      revision: (head?.revision ?? 0) + 1,
      updatedAt: new Date(),
    };
    if (!head) {
      try {
        await LegalDocumentHead.create({ _id: key, revision: draft.revision, draft });
      } catch (error) {
        if ((error as { code?: number })?.code === 11000) return conflict();
        throw error;
      }
    } else {
      // Single head-level CAS prevents overwriting a newer edit or publication.
      const result = await LegalDocumentHead.updateOne(
        { _id: key, revision: head.revision, "draft.revision": head.draft?.revision ?? null },
        { $set: { revision: draft.revision, draft } },
      );
      if (result.matchedCount !== 1) return conflict();
    }
    return { draft };
  },

  async publish(key: string, expectedRevision: number, publishedBy: string) {
    const head = await LegalDocumentHead.findById(key).select("revision draft published.version").lean();
    const draft = head?.draft;
    if (!head || !draft || draft.revision !== expectedRevision) return conflict();
    if (!hasPublishableLegalContent(draft.blocks)) {
      throw new LegalDocumentError(400, "Escreva o conteúdo antes de publicar.");
    }

    // Stage an immutable body. It is not readable through the API until the CAS below references it.
    // Head stores only metadata; full histories don't grow a single BSON document with long text.
    const body = await LegalDocumentVersion.create({ docKey: key, blocks: draft.blocks });
    const ref: LegalDocumentVersionRef = {
      _id: body._id,
      version: (head.published?.version ?? 0) + 1,
      publishedAt: new Date(),
      publishedBy,
    };
    const result = await LegalDocumentHead.updateOne(
      { _id: key, revision: head.revision, "draft.revision": expectedRevision },
      { $set: { published: ref, draft: null }, $push: { history: ref }, $inc: { revision: 1 } },
    );
    if (result.matchedCount !== 1) {
      // Definite CAS loss: no reader could have seen this private staged body.
      // On ambiguous DB error leave it unreferenced; never delete a potentially published version.
      await LegalDocumentVersion.deleteOne({ _id: body._id, docKey: key }).catch(() => undefined);
      return conflict();
    }
    return { document: { ...summary(ref), blocks: draft.blocks } };
  },
};
