import mongoose, { Schema, Types } from "mongoose";
import { LegalDocumentBlock, LegalDocumentRun } from "../v2/common/legalDocumentContent";

export interface LegalDocumentDraft {
  blocks: LegalDocumentBlock[];
  revision: number;
  updatedAt: Date;
}

export interface LegalDocumentVersionRef {
  _id: Types.ObjectId;
  version: number;
  publishedAt: Date;
  publishedBy: string;
}

interface LegalDocumentHeadRecord {
  _id: string;
  revision: number;
  draft: LegalDocumentDraft | null;
  published: LegalDocumentVersionRef | null;
  history: LegalDocumentVersionRef[];
}

interface LegalDocumentVersionRecord {
  docKey: string;
  blocks: LegalDocumentBlock[];
}

const versionRefSchema = new Schema<LegalDocumentVersionRef>({
  _id: { type: Schema.Types.ObjectId, required: true },
  version: { type: Number, required: true },
  publishedAt: { type: Date, required: true },
  publishedBy: { type: String, required: true },
}, { _id: false });

const runSchema = new Schema<LegalDocumentRun>({
  text: { type: String },
  bold: { type: Boolean },
  italic: { type: Boolean },
  underline: { type: Boolean },
  font: { type: String, enum: ["sans", "serif", "mono"] },
  size: { type: Number, min: 8, max: 48 },
  href: { type: String },
}, { _id: false });

const blockSchema = new Schema<LegalDocumentBlock>({
  kind: { type: String, enum: ["p", "h1", "h2", "ul", "ol"], required: true },
  align: { type: String, enum: ["left", "center", "right", "justify"] },
  runs: { type: [runSchema], default: [] },
}, { _id: false });

const draftSchema = new Schema<LegalDocumentDraft>({
  // Shape and size validated by the legal document service before every write.
  blocks: { type: [blockSchema], default: [], required: true },
  revision: { type: Number, required: true },
  updatedAt: { type: Date, required: true },
}, { _id: false });

const headSchema = new Schema<LegalDocumentHeadRecord>({
  _id: { type: String, required: true },
  revision: { type: Number, required: true },
  draft: { type: draftSchema, default: null },
  published: { type: versionRefSchema, default: null },
  history: { type: [versionRefSchema], default: [] },
}, { versionKey: false, writeConcern: { w: "majority" } });

const versionSchema = new Schema<LegalDocumentVersionRecord>({
  docKey: { type: String, required: true, immutable: true },
  blocks: { type: [blockSchema], required: true, immutable: true },
}, { versionKey: false, writeConcern: { w: "majority" } });

export const LegalDocumentHead = mongoose.model<LegalDocumentHeadRecord>("LegalDocumentHead", headSchema);
export const LegalDocumentVersion = mongoose.model<LegalDocumentVersionRecord>("LegalDocumentVersion", versionSchema);
