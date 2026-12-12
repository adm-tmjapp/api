import { Types } from "mongoose";
import Feedback from "../../models/RideRatingFeedback";

export function feedbackPolicy(env: NodeJS.ProcessEnv = process.env) {
  const days = Number(env.TMJ_RATING_FEEDBACK_RETENTION_DAYS);
  const readers = new Set(
    (env.TMJ_RATING_FEEDBACK_SUPPORT_IDS ?? "")
      .split(",").map((id) => id.trim().toLowerCase())
      .filter((id) => /^[0-9a-f]{24}$/.test(id)),
  );
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650 || !readers.size) {
    return null;
  }
  return { days, readers };
}

type FeedbackError = (status: number, code: "COMMENT_INVALID" | "COMMENT_UNAVAILABLE", message: string) => Error;

export function prepareRatingFeedback(raw: unknown, error: FeedbackError) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw error(422, "COMMENT_INVALID", "Informe um comentário em texto.");
  }
  const comment = raw.trim();
  if (!comment) return null;
  if (Array.from(comment).length > 500) {
    throw error(422, "COMMENT_INVALID", "O comentário deve ter até 500 caracteres.");
  }
  const policy = feedbackPolicy();
  if (!policy) {
    throw error(409, "COMMENT_UNAVAILABLE", "Comentário indisponível. Você pode enviar só as estrelas.");
  }
  return { comment, days: policy.days };
}

export async function saveRatingFeedback(
  rideId: string, direction: "driver" | "passenger",
  feedback: NonNullable<ReturnType<typeof prepareRatingFeedback>>,
) {
  await Feedback.init();
  const now = new Date();
  const key = { rideId: new Types.ObjectId(rideId), direction };
  // A retry replaces the same feedback (without restarting retention).
  const update = {
    $set: { comment: feedback.comment },
    $setOnInsert: { expiresAt: new Date(now.getTime() + feedback.days * 86_400_000) },
  };
  try {
    await Feedback.updateOne(key, update, { upsert: true });
  } catch (error: unknown) {
    if ((error as { code?: unknown })?.code !== 11000) throw error;
    await Feedback.updateOne(key, update);
  }
}

export function mayReadRatingFeedback(id: string | undefined, role: string | undefined) {
  return role === "admin" && !!id && feedbackPolicy()?.readers.has(id.toLowerCase()) === true;
}

export async function listRatingFeedback(rideId: string) {
  const rows = await Feedback.find({
    rideId: new Types.ObjectId(rideId), expiresAt: { $gt: new Date() },
  }).select("direction comment createdAt -_id").lean();
  return rows.map(({ direction, comment, createdAt }) => ({ direction, comment, createdAt }));
}
