import { Router } from "express";
import multer from "multer";
import authMiddleware from "../../middlewares/authMiddleware";
import { asyncHandler } from "../common/asyncHandler";
import { passengerAppController } from "../controllers/passengerAppController";
import { paymentV2Controller } from "../controllers/paymentV2Controller";
import { createRideChatController } from "../controllers/rideChatController";
import { passengerDeviceTokenController } from "../controllers/passengerDeviceTokenController";

import { lookupFriendDriver } from "../services/friendRide";

const router = Router();
const lookupAttempts = new Map<string, number>();
let lookupWindowEnd = 0;
const upload = multer({ storage: multer.memoryStorage() });

router.use(authMiddleware("passenger"));

const passengerChatController = createRideChatController("passenger");

router.post("/friend-ride/lookup", asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (process.env.FRIEND_RIDE_ENABLED !== "true") {
    res.status(404).json({ message: "Busca de motorista indisponível." });
    return;
  }
  const now = Date.now();
  if (now >= lookupWindowEnd) {
    lookupAttempts.clear();
    lookupWindowEnd = now + 60_000;
  }
  const id = req.user?.id;
  if (!id) {
    res.sendStatus(401);
    return;
  }
  const attempts = lookupAttempts.get(id) || 0;
  if (attempts >= 5 || (!attempts && lookupAttempts.size >= 10_000)) {
    res.setHeader("Retry-After", Math.ceil((lookupWindowEnd - now) / 1000));
    res.status(429).json({ message: "Aguarde um minuto antes de buscar novamente." });
    return;
  }
  lookupAttempts.set(id, attempts + 1);
  res.json({ driver: await lookupFriendDriver(id, req.body?.phone) });
}));

router.post("/rides/request", asyncHandler(passengerAppController.createRide));
router.post("/rides", asyncHandler(passengerAppController.createRide));
router.put("/rides/:id/checkout", asyncHandler(passengerAppController.checkoutRide));
router.get("/rides", asyncHandler(passengerAppController.listRides));
router.get("/rides/:id", asyncHandler(passengerAppController.getRide));
router.get("/rides/:id/status", asyncHandler(passengerAppController.getRideStatus));
router.post(
  "/rides/:rideId/rating",
  asyncHandler(passengerAppController.rateDriver),
);
router.patch("/rides/:id/cancel", asyncHandler(passengerAppController.cancelRide));
router.post(
  "/rides/:id/realtime-token",
  asyncHandler(passengerAppController.issueRealtimeToken),
);
router.get("/rides/:id/eta", asyncHandler(passengerAppController.getRideEta));
router.get("/rides/:rideId/messages", asyncHandler(passengerChatController.list));
router.post("/rides/:rideId/messages", asyncHandler(passengerChatController.send));
router.get("/rides/:rideId/messages/unread-count", asyncHandler(passengerChatController.unreadCount));
router.patch(
  "/rides/:rideId/messages/read",
  asyncHandler(passengerChatController.markRead),
);
router.post("/device-token", asyncHandler(passengerDeviceTokenController.register));

router.get("/profile", asyncHandler(passengerAppController.getProfile));
router.put("/profile", asyncHandler(passengerAppController.updateProfile));

router.post("/payments", asyncHandler(passengerAppController.createPayment));
router.get(
  "/payments/options",
  asyncHandler(paymentV2Controller.getPassengerPaymentOptions),
);
router.get(
  "/payments/methods",
  asyncHandler(passengerAppController.listPaymentMethods),
);
router.post(
  "/payments/methods/card-tokenize",
  asyncHandler(paymentV2Controller.tokenizePassengerCard),
);
router.post(
  "/payments/methods",
  asyncHandler(passengerAppController.createPaymentMethod),
);
router.delete(
  "/payments/methods/:id",
  asyncHandler(passengerAppController.deletePaymentMethod),
);
router.patch(
  "/payments/methods/:id/default",
  asyncHandler(passengerAppController.setDefaultPaymentMethod),
);
router.post(
  "/rides/:rideId/payments/pix",
  asyncHandler(paymentV2Controller.createPassengerPixPayment),
);
router.post(
  "/rides/:rideId/payments/card",
  asyncHandler(paymentV2Controller.createPassengerCardPayment),
);
router.post(
  "/rides/:rideId/payments/card/saved",
  asyncHandler(paymentV2Controller.createPassengerCardPayment),
);
router.get(
  "/rides/:rideId/payments/status",
  asyncHandler(paymentV2Controller.getPassengerRidePaymentStatus),
);
router.get(
  "/rides/:rideId/payments/receipt",
  asyncHandler(paymentV2Controller.getPassengerRidePaymentReceipt),
);
router.post(
  "/rides/:rideId/payments/cancel",
  asyncHandler(paymentV2Controller.cancelPassengerRidePayment),
);

router.post(
  "/profile/photo",
  upload.single("file"),
  asyncHandler(passengerAppController.uploadProfilePhoto),
);
router.get("/profile/address", asyncHandler(passengerAppController.getAddress));
router.put("/profile/address", asyncHandler(passengerAppController.updateAddress));
router.get(
  "/profile/address-history",
  asyncHandler(passengerAppController.getAddressHistory),
);
router.post(
  "/profile/address-history",
  asyncHandler(passengerAppController.saveAddressHistory),
);

router.get(
  "/onboarding-status",
  asyncHandler(passengerAppController.getOnboardingStatus),
);

router.get(
  "/notifications",
  asyncHandler(passengerAppController.listNotifications),
);
router.patch(
  "/notifications/:id/read",
  asyncHandler(passengerAppController.markNotificationRead),
);
router.patch(
  "/notifications/read-all",
  asyncHandler(passengerAppController.markAllNotificationsRead),
);

export default router;
