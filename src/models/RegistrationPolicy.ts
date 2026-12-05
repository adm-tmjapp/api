import { model, Schema } from "mongoose";

export const registrationRoles = ["passenger", "driver"] as const;
export const registrationModes = ["invite_only", "open", "paused"] as const;
export type RegistrationRole = (typeof registrationRoles)[number];
export type RegistrationMode = (typeof registrationModes)[number];

export default model("RegistrationPolicy", new Schema({
  _id: { type: String, enum: registrationRoles, required: true },
  mode: { type: String, enum: registrationModes, required: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  updatedAt: { type: Date, required: true },
  revision: { type: Number, required: true },
}, { versionKey: false }));
