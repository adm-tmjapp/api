import { Router } from "express";
import multer from "multer";
import authMiddleware from "../../middlewares/authMiddleware";
import Driver from "../../models/Driver";
import Vehicle from "../../models/Vehicle";
import User from "../../models/User";
import VehicleController from "../../controllers/vehicleController";
import DriverDocumentController from "../../controllers/driverDocumentController";
import { UserController } from "../../controllers/userController";
import { asyncHandler } from "../common/asyncHandler";
import { driverDashboardController } from "../controllers/driverDashboardController";
import { driverRealtimeController } from "../controllers/driverRealtimeController";
import { driverRideHistoryController } from "../controllers/driverRideHistoryController";
import { driverRideSupportController } from "../controllers/driverRideSupportController";
import { driverWalletController } from "../controllers/driverWalletController";
import { resubmitDriverDocument, DriverDocumentResubmissionError } from "../services/driverDocumentResubmissionService";
import { driverProfileController } from "../controllers/driverProfileController";
import { driverVehicleProfileController } from "../controllers/driverVehicleProfileController";
import { driverLocationController } from "../controllers/driverLocationController";
import { driverDeviceTokenController } from "../controllers/driverDeviceTokenController";
import { createRideChatController } from "../controllers/rideChatController";
import { listDriverDocumentDecisions } from "../services/driverDocumentDecisionService";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});
const profilePhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1 * 1024 * 1024 },
});

// Drivers and admins may update the authenticated user's profile photo.
router.put(
  "/profile/photo",
  authMiddleware(["driver", "admin"]),
  profilePhotoUpload.single("file"),
  asyncHandler(UserController.uploadOwnProfilePhoto),
);

// The Drive API is available to both driver accounts and admin test accounts.
// Individual handlers still resolve the authenticated user's own resources.
router.use(authMiddleware(["driver", "admin"]));

router.get("/notifications/document-decisions", asyncHandler(async (req, res) => {
  if (!req.user?.id) return res.status(401).json({ success: false, message: "Sessão inválida." });
  const decisions = await listDriverDocumentDecisions(req.user.id);
  return res.json({ success: true, data: decisions });
}));

const driverChatController = createRideChatController("driver");

router.post(
  "/profile/register",
  asyncHandler(async (req, res) => {
    const { licenseNumber, vehicle } = req.body;
    const userId = req.user?.id;

    const newDriver = await Driver.create({ userId, licenseNumber, vehicle });
    res.status(201).json({ message: "Motorista registrado", newDriver });
  }),
);

router.get("/profile", asyncHandler(driverProfileController.getProfile));

router.put("/profile", asyncHandler(driverProfileController.updateProfile));

router.get(
  "/profile/vehicle",
  asyncHandler(driverProfileController.getVehicle),
);

router.get(
  "/profile/vehicles",
  asyncHandler(driverVehicleProfileController.listVehicles),
);

router.post(
  "/profile/vehicles",
  asyncHandler(driverVehicleProfileController.createVehicle),
);

router.patch(
  "/profile/vehicles/:vehicleId/activate",
  asyncHandler(driverVehicleProfileController.activateVehicle),
);

router.get(
  "/profile/vehicles/:vehicleId/documents",
  asyncHandler(driverVehicleProfileController.getDocuments),
);

router.post(
  "/profile/vehicles/:vehicleId/documents",
  upload.single("file"),
  asyncHandler(driverVehicleProfileController.uploadDocuments),
);

router.post(
  "/profile/vehicles/:vehicleId/photo",
  upload.single("file"),
  asyncHandler(driverVehicleProfileController.uploadPhoto),
);

router.get(
  "/profile/documents",
  asyncHandler(driverProfileController.getDocuments),
);

router.post(
  "/profile/documents/resubmission",
  authMiddleware("driver"),
  upload.single("file"),
  asyncHandler(async (req, res) => {
    try {
      await resubmitDriverDocument(req.user?.id, req.body?.documentId, req.body?.item, req.file);
      return res.status(200).json({ success: true });
    } catch (error) {
      if (error instanceof DriverDocumentResubmissionError) {
        return res.status(error.status).json({ success: false, message: error.message });
      }
      return res.status(500).json({ success: false, message: "Falha ao reenviar o documento." });
    }
  }),
);

router.get(
  "/profile/address",
  asyncHandler(driverProfileController.getAddress),
);

router.put(
  "/profile/address",
  asyncHandler(driverProfileController.updateAddress),
);

router.get(
  "/profile/address-history",
  asyncHandler(driverProfileController.getAddressHistory),
);

router.post(
  "/profile/address-history",
  asyncHandler(driverProfileController.saveAddressHistory),
);

router.get(
  "/profile/security",
  asyncHandler(driverProfileController.getSecurity),
);

router.get(
  "/profile/:userId",
  asyncHandler(async (req, res) => {
    const { userId } = req.params;

    const userObj = await User.findOne({ userId });
    const vehicleObj = await Vehicle.findOne({ userId }, "_id status");

    if (!vehicleObj) {
      res.status(404).json({ message: "Veículo não encontrado" });
      return;
    }

    res.json({ user: userObj, vehicle: vehicleObj });
  }),
);

router.post(
  "/onboarding/documents",
  upload.fields([
    { name: "cnhFront", maxCount: 1 },
    { name: "cnhBack", maxCount: 1 },
    { name: "selfie", maxCount: 1 },
  ]),
  asyncHandler(DriverDocumentController.uploadDriverOnboardingDocuments),
);

router.post(
  "/onboarding/vehicle",
  asyncHandler(VehicleController.saveOnboardingVehicle),
);

// O onboarding permanece acessível para que o motorista possa confirmar o
// e-mail. Funcionalidades operacionais só ficam disponíveis após a confirmação.
router.use(
  asyncHandler(async (req, res, next) => {
    if (req.user?.role === "admin") {
      next?.();
      return;
    }

    const user = await User.findById(req.user?.id)
      .select("emailVerified")
      .lean();
    if (!user?.emailVerified) {
      res.status(403).json({
        success: false,
        code: "EMAIL_NOT_VERIFIED",
        message: "Confirme seu e-mail antes de acessar esta funcionalidade.",
      });
      return;
    }

    next?.();
  }),
);

router.get("/dashboard", asyncHandler(driverDashboardController.getDashboard));

router.patch(
  "/availability",
  asyncHandler(driverDashboardController.updateAvailability),
);

router.get("/friend-ride/preference", authMiddleware("driver"), asyncHandler(async (req, res) => {
  if (process.env.FRIEND_RIDE_ENABLED !== "true") { res.sendStatus(404); return; }
  res.setHeader("Cache-Control", "no-store");
  if (!req.user?.id) { res.sendStatus(401); return; }
  const driver = await Driver.findOne({ userId: req.user.id }).select("acceptsFriendRides").lean();
  if (!driver) { res.sendStatus(404); return; }
  res.json({ enabled: driver.acceptsFriendRides === true });
}));

router.put("/friend-ride/preference", authMiddleware("driver"), asyncHandler(async (req, res) => {
  if (process.env.FRIEND_RIDE_ENABLED !== "true") { res.sendStatus(404); return; }
  if (!req.user?.id) { res.sendStatus(401); return; }
  if (typeof req.body?.enabled !== "boolean") { res.sendStatus(422); return; }
  const driver = await Driver.findOneAndUpdate(
    { userId: req.user.id },
    { $set: { acceptsFriendRides: req.body.enabled } },
    { new: true, projection: { acceptsFriendRides: 1 } },
  ).lean();
  if (!driver) { res.sendStatus(404); return; }
  res.json({ enabled: driver.acceptsFriendRides === true });
}));

router.post("/location", asyncHandler(driverLocationController.update));

router.post(
  "/device-token",
  asyncHandler(driverDeviceTokenController.register),
);

router.get(
  "/rides/pending",
  asyncHandler(driverDashboardController.listPendingRides),
);

router.post(
  "/rides/:rideId/accept",
  asyncHandler(driverDashboardController.acceptRide),
);

router.post(
  "/rides/:rideId/arrive",
  asyncHandler(driverDashboardController.arriveRide),
);

router.post(
  "/rides/:rideId/start",
  asyncHandler(driverDashboardController.startRide),
);

router.post(
  "/rides/:rideId/complete",
  asyncHandler(driverDashboardController.completeRide),
);
router.post(
  "/rides/:rideId/rating",
  asyncHandler(driverDashboardController.ratePassenger),
);

router.get(
  "/rides/current",
  asyncHandler(driverDashboardController.getCurrentRide),
);
router.get("/rides/:rideId/messages", asyncHandler(driverChatController.list));
router.post("/rides/:rideId/messages", asyncHandler(driverChatController.send));
router.get(
  "/rides/:rideId/messages/unread-count",
  asyncHandler(driverChatController.unreadCount),
);
router.patch(
  "/rides/:rideId/messages/read",
  asyncHandler(driverChatController.markRead),
);

router.post(
  "/rides/:rideId/realtime-token",
  asyncHandler(driverRealtimeController.issueRealtimeToken),
);

router.post(
  "/rides/:rideId/location/snapshot",
  asyncHandler(driverRealtimeController.saveLocationSnapshot),
);

router.get(
  "/rides/:rideId/eta",
  asyncHandler(driverRealtimeController.getRideEta),
);

router.get(
  "/rides/history/summary",
  asyncHandler(driverRideHistoryController.getSummary),
);

router.get(
  "/rides/history",
  asyncHandler(driverRideHistoryController.getHistory),
);

router.get(
  "/rides/:rideId/history-detail",
  asyncHandler(driverRideHistoryController.getHistoryDetail),
);

router.get(
  "/rides/:rideId/support/options",
  asyncHandler(driverRideSupportController.getSupportOptions),
);

router.get(
  "/rides/:rideId/support/tickets",
  asyncHandler(driverRideSupportController.listTickets),
);

router.post(
  "/rides/:rideId/support/tickets",
  asyncHandler(driverRideSupportController.createSupportTicket),
);

router.post(
  "/rides/:rideId/support/payment-issue",
  asyncHandler(driverRideSupportController.createPaymentIssue),
);

router.post(
  "/rides/:rideId/support/forgotten-object",
  asyncHandler(driverRideSupportController.createForgottenObject),
);

router.post(
  "/rides/:rideId/support/passenger-absent",
  asyncHandler(driverRideSupportController.createPassengerAbsent),
);

router.get("/wallet/summary", asyncHandler(driverWalletController.getSummary));

router.get(
  "/wallet/activities",
  asyncHandler(driverWalletController.getActivities),
);

router.post(
  "/wallet/withdrawals",
  asyncHandler(driverWalletController.createPixTransfer),
);

router.get(
  "/wallet/withdrawals",
  asyncHandler(driverWalletController.listTransfers),
);

router.post(
  "/wallet/transfers/pix",
  asyncHandler(driverWalletController.createPixTransfer),
);

router.get(
  "/wallet/transfers/:transferId",
  asyncHandler(driverWalletController.getTransfer),
);

router.get(
  "/wallet/transfers/:transferId/receipt",
  asyncHandler(driverWalletController.getTransferReceipt),
);

router.post("/vehicles", asyncHandler(VehicleController.createVehicle));
router.get("/vehicles", asyncHandler(VehicleController.listVehicles));
router.get("/vehicles/:id", asyncHandler(VehicleController.getVehicleById));
router.put("/vehicles/:id", asyncHandler(VehicleController.updateVehicle));
router.delete("/vehicles/:id", asyncHandler(VehicleController.deleteVehicle));
router.post(
  "/vehicles/:id/documents",
  asyncHandler(VehicleController.addDocument),
);
router.delete(
  "/vehicles/:id/documents",
  asyncHandler(VehicleController.removeDocument),
);
router.put("/vehicles/:id/photo", asyncHandler(VehicleController.updatePhoto));

router.post(
  "/driver-documents",
  asyncHandler(DriverDocumentController.createDocument),
);
router.get(
  "/driver-documents",
  asyncHandler(DriverDocumentController.listDocuments),
);
router.get(
  "/driver-documents/:id",
  asyncHandler(DriverDocumentController.getDocumentById),
);
router.put(
  "/driver-documents/:id",
  asyncHandler(DriverDocumentController.updateDocument),
);
router.delete(
  "/driver-documents/:id",
  asyncHandler(DriverDocumentController.deleteDocument),
);

export default router;
