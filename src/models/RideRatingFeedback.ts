import mongoose, { Schema } from "mongoose";

const schema = new Schema({
  rideId: { type: Schema.Types.ObjectId, required: true },
  direction: { type: String, enum: ["driver", "passenger"], required: true },
  comment: { type: String, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

schema.index({ rideId: 1, direction: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("RideRatingFeedback", schema);
