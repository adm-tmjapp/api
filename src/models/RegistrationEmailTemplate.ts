import { model, Schema } from "mongoose";
import { registrationRoles } from "./RegistrationPolicy";

export default model("RegistrationEmailTemplate", new Schema({
  _id: { type: String, enum: registrationRoles, required: true },
  subject: { type: String, required: true, maxlength: 160 },
  body: { type: String, required: true, maxlength: 4000 },
  revision: { type: Number, required: true },
  updatedAt: { type: Date, required: true },
  updatedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
}, { versionKey: false }));
