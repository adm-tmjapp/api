import admin from "../../config/firebase";
import { driverDeviceTokenService } from "./driverDeviceTokenService";

type PushCandidate = {
  driverUserId: string;
  token: string;
};

export const driverPushService = {
  async sendDocumentStatus(
    candidates: PushCandidate[],
    payload: {
      documentId: string;
      documentType: string;
      status: "APPROVED" | "REJECTED";
      reason?: string | null;
    },
  ) {
    const title =
      payload.status === "APPROVED"
        ? "Documento aprovado"
        : "Documento rejeitado";
    const body =
      payload.status === "APPROVED"
        ? `Seu documento ${payload.documentType} foi aprovado.`
        : `Seu documento ${payload.documentType} foi rejeitado.${payload.reason ? ` Motivo: ${payload.reason}` : ""}`;
    await Promise.all(
      candidates.map(async (candidate) => {
        try {
          await admin.messaging().send({
            token: candidate.token,
            notification: { title, body },
            data: {
              type: "DRIVER_DOCUMENT_STATUS",
              documentId: payload.documentId,
              documentType: payload.documentType,
              status: payload.status,
              reason: payload.reason || "",
            },
            android: {
              priority: "high",
              notification: { channelId: "tmj_documents", sound: "default" },
            },
            apns: { payload: { aps: { sound: "default" } } },
          });
        } catch (error: any) {
          const code = String(error?.code || error?.errorInfo?.code || "");
          if (
            [
              "messaging/invalid-argument",
              "messaging/registration-token-not-registered",
              "messaging/invalid-registration-token",
            ].includes(code)
          ) {
            await driverDeviceTokenService.deactivateToken(candidate.token);
          }
        }
      }),
    );
  },

  async sendNewRideRequest(
    candidates: PushCandidate[],
    payload: {
      rideId: string;
      pickupAddress: string | null;
      distanceKm: number;
      etaMin: number;
      price: number;
    },
  ) {
    const notifiedDriverUserIds: string[] = [];

    function shouldDeactivateToken(error: any) {
      const code = String(error?.code || error?.errorInfo?.code || "");
      return [
        "messaging/invalid-argument",
        "messaging/registration-token-not-registered",
        "messaging/invalid-registration-token",
      ].includes(code);
    }

    for (const candidate of candidates) {
      try {
        await admin.messaging().send({
          token: candidate.token,
          notification: {
            title: "Nova corrida disponível",
            body: payload.pickupAddress || "Você tem uma nova corrida próxima",
          },
          android: {
            priority: "high",
            notification: {
              channelId: "tmj_new_rides",
              sound: "default",
              defaultSound: true,
            },
          },
          apns: {
            headers: {
              "apns-priority": "10",
            },
            payload: {
              aps: {
                sound: "default",
              },
            },
          },
          data: {
            type: "NEW_RIDE_REQUEST",
            rideId: payload.rideId,
            pickupAddress: payload.pickupAddress || "",
            distanceKm: String(payload.distanceKm),
            etaMin: String(payload.etaMin),
            price: String(payload.price),
          },
        });

        notifiedDriverUserIds.push(candidate.driverUserId);
      } catch (error: any) {
        console.error(
          "[driverPushService.sendNewRideRequest] failed to send push",
          {
            driverUserId: candidate.driverUserId,
            tokenPreview: String(candidate.token).slice(0, 25),
            code: error?.code || error?.errorInfo?.code || null,
            message: error?.message || null,
          },
        );

        if (shouldDeactivateToken(error)) {
          await driverDeviceTokenService.deactivateToken(candidate.token);
        }
      }
    }

    return {
      notifiedDriverUserIds,
    };
  },
};
