import { model, Schema } from "mongoose";
import { registrationRoles } from "./RegistrationPolicy";

const schema = new Schema({
  role: { type: String, enum: registrationRoles, required: true },
  codeHash: { type: String, unique: true, required: true, select: false },
  codeSuffix: { type: String, required: true },
  issuedBy: { type: Schema.Types.ObjectId, required: true },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date, default: null },
  usedBy: { type: Schema.Types.ObjectId, ref: "User" },
  emailStatus: { type: String, enum: ["sending", "sent", "uncertain"], default: null },
  emailReservedAt: { type: Date },
  emailRequestedBy: { type: Schema.Types.ObjectId, ref: "User" },
  emailSentAt: { type: Date },
  revokedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ role: 1, createdAt: -1 });
export default model("RegistrationInvite", schema);
