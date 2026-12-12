import mongoose from "mongoose";
import PaymentGatewayCustomer from "../../models/PaymentGatewayCustomer";
import PassengerPaymentMethod from "../../models/PassengerPaymentMethod";
import PassengerCardPaymentAttempt from "../../models/PassengerCardPaymentAttempt";
import RidePayment from "../../models/RidePayment";
import Ride from "../../models/Ride";
import User from "../../models/User";
import { paymentPolicyEngine } from "./PaymentPolicyEngine";
import { createPaymentProvider } from "../providers/PaymentProviderFactory";
import { rideMatchingService } from "../../v2/services/rideMatchingService";

type EnsureCustomerInput = {
  userId: string;
  provider?: string | null;
};

type TokenizeCardInput = {
  userId: string;
  holderName: string;
  number: string;
  expiryMonth: string;
  expiryYear: string;
  ccv: string;
  label?: string | null;
  setAsDefault?: boolean;
  remoteIp?: string | null;
};

type CreatePixPaymentInput = {
  rideId: string;
  passengerId: string;
  driverId?: string | null;
  amount: number;
  description: string;
  cityId?: string | null;
  productId?: string | null;
  operationId?: string | null;
};

type CardDetailsInput = {
  holderName: string;
  number: string;
  expiryMonth: string;
  expiryYear: string;
  ccv: string;
};

type CreateCardPaymentInput = {
  rideId: string;
  passengerId: string;
  driverId?: string | null;
  amount: number;
  description: string;
  cityId?: string | null;
  productId?: string | null;
  operationId?: string | null;
  savedPaymentMethodId?: string | null;
  card?: CardDetailsInput | null;
  saveCard?: boolean;
  setAsDefault?: boolean;
  label?: string | null;
  remoteIp?: string | null;
};

function ensureValidObjectId(value: string, message: string) {
  if (!mongoose.Types.ObjectId.isValid(value)) {
    const error = new Error(message) as Error & {
      statusCode?: number;
      code?: string;
    };
    error.statusCode = 422;
    error.code = "VALIDATION_ERROR";
    throw error;
  }
}

function ensureRequiredCardFields(card: CardDetailsInput | null | undefined) {
  const missing: string[] = [];

  if (!card?.holderName?.trim()) missing.push("holderName");
  if (!card?.number?.trim()) missing.push("number");
  if (!card?.expiryMonth?.trim()) missing.push("expiryMonth");
  if (!card?.expiryYear?.trim()) missing.push("expiryYear");
  if (!card?.ccv?.trim()) missing.push("ccv");

  if (missing.length) {
    const error = new Error("Dados do cartão são obrigatórios.") as Error & {
      statusCode?: number;
      code?: string;
      details?: Record<string, unknown>;
    };
    error.statusCode = 422;
    error.code = "VALIDATION_ERROR";
    error.details = { missingFields: missing };
    throw error;
  }
}

function ensurePositivePaymentAmount(amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) {
    const error = new Error("Valor da cobrança inválido.") as Error & {
      statusCode?: number;
      code?: string;
    };
    error.statusCode = 422;
    error.code = "INVALID_PAYMENT_AMOUNT";
    throw error;
  }
}

function normalizeCpf(value?: string | null) {
  const cpf = String(value || "").replace(/\D/g, "");
  if (cpf.length !== 11 || /^([0-9])\1{10}$/.test(cpf)) return null;

  let sum = 0;
  for (let index = 0; index < 9; index += 1) sum += Number(cpf[index]) * (10 - index);
  let digit = (sum * 10) % 11;
  if (digit === 10) digit = 0;
  if (digit !== Number(cpf[9])) return null;

  sum = 0;
  for (let index = 0; index < 10; index += 1) sum += Number(cpf[index]) * (11 - index);
  digit = (sum * 10) % 11;
  if (digit === 10) digit = 0;
  return digit === Number(cpf[10]) ? cpf : null;
}

function ensurePaymentCustomerCpf(cpf?: string | null) {
  const normalized = normalizeCpf(cpf);
  if (normalized) return normalized;
  const error = new Error("Informe um CPF válido no seu perfil antes de pagar.") as Error & {
    statusCode?: number;
    code?: string;
  };
  error.statusCode = 422;
  error.code = "CUSTOMER_DOCUMENT_REQUIRED";
  throw error;
}

function getPaymentProviderFailure(error: unknown) {
  const typed = error as Error & {
    code?: string;
    statusCode?: number;
    details?: Record<string, unknown>;
  };
  const details = typed.details || {};
  const providerErrors = Array.isArray(details.providerErrors)
    ? details.providerErrors
        .map((item: any) => ({
          code: item?.code ? String(item.code) : undefined,
          description: item?.description ? String(item.description) : undefined,
        }))
        .filter((item) => item.code || item.description)
        .slice(0, 5)
    : [];

  return {
    code: typed.code || "PAYMENT_PROVIDER_ERROR",
    message: typed.message || "Falha no provedor de pagamento.",
    retryable: typed.code === "PAYMENT_PROVIDER_ERROR" || Number(typed.statusCode || 0) >= 500,
    providerStatus: Number(details.providerStatus || typed.statusCode || 0) || null,
    providerPaymentId: details.providerPaymentId ? String(details.providerPaymentId) : null,
    providerErrors,
  };
}

function assertCardDetails(card: CardDetailsInput | null | undefined): CardDetailsInput {
  ensureRequiredCardFields(card);
  return card as CardDetailsInput;
}

export const paymentOrchestrator = {
  async getPaymentOptions(context: {
    rideId?: string | null;
    cityId?: string | null;
    productId?: string | null;
    operationId?: string | null;
  }) {
    let rideContext = {
      cityId: context.cityId || null,
      productId: context.productId || null,
      operationId: context.operationId || null,
    };

    if (context.rideId && !rideContext.productId) {
      const ride = await Ride.findById(context.rideId).lean();
      rideContext = {
        cityId: rideContext.cityId,
        productId: rideContext.productId || ((ride as any)?.product?.id as string) || null,
        operationId: rideContext.operationId,
      };
    }

    const policy = await paymentPolicyEngine.resolve({
      cityId: rideContext.cityId,
      productId: rideContext.productId,
      operationId: rideContext.operationId,
    });

    return {
      enabledMethods: [
        {
          type: "PIX",
          enabled: policy.enabledMethods.includes("PIX"),
          label: "PIX",
          reason: policy.enabledMethods.includes("PIX")
            ? null
            : "Forma de pagamento temporariamente indisponível.",
        },
        {
          type: "CREDIT_CARD",
          enabled: policy.enabledMethods.includes("CREDIT_CARD"),
          label: "Cartão de Crédito",
          reason: policy.enabledMethods.includes("CREDIT_CARD")
            ? null
            : "Forma de pagamento temporariamente indisponível.",
        },
      ],
      defaultMethod: policy.defaultMethod,
      allowSavedCard: policy.allowSavedCard,
      provider: policy.provider,
      rideId: context.rideId || null,
    };
  },

  async ensureProviderCustomer(input: EnsureCustomerInput) {
    const policy = await paymentPolicyEngine.resolve();
    const providerName = input.provider || policy.provider || "asaas";
    const provider = createPaymentProvider(providerName);

    const user = await User.findById(input.userId).lean();
    if (!user) {
      throw new Error("Usuário não encontrado para criar customer no gateway.");
    }

    const cpfCnpj = ensurePaymentCustomerCpf(user.cpf);
    const existing = await PaymentGatewayCustomer.findOne({
      userId: new mongoose.Types.ObjectId(input.userId),
      provider: provider.name,
    });

    const customerInput = {
      name: user.name,
      email: user.email,
      cpfCnpj,
      mobilePhone: user.phone || null,
    };

    if (existing) {
      const updated = await provider.updateCustomer(existing.providerCustomerId, customerInput);
      existing.metadata = updated.raw;
      await existing.save();
      return existing;
    }

    const created = await provider.createCustomer(customerInput);

    return PaymentGatewayCustomer.create({
      userId: new mongoose.Types.ObjectId(input.userId),
      provider: provider.name,
      providerCustomerId: created.providerCustomerId,
      metadata: created.raw,
    });
  },

  async tokenizePassengerCard(input: TokenizeCardInput) {
    const policy = await paymentPolicyEngine.resolve();
    paymentPolicyEngine.assertMethodEnabled(policy, "CREDIT_CARD");
    paymentPolicyEngine.assertSavedCardAllowed(policy);
    ensureRequiredCardFields(input);

    const user = await User.findById(input.userId).lean();
    if (!user) {
      throw new Error("Usuário não encontrado para salvar o cartão.");
    }

    const provider = createPaymentProvider(policy.provider);
    const gatewayCustomer = await this.ensureProviderCustomer({
      userId: input.userId,
      provider: provider.name,
    });

    const tokenized = await provider.tokenizeCard({
      providerCustomerId: gatewayCustomer.providerCustomerId,
      card: {
        holderName: input.holderName,
        number: input.number,
        expiryMonth: input.expiryMonth,
        expiryYear: input.expiryYear,
        ccv: input.ccv,
      },
      holderInfo: {
        name: user.name,
        email: user.email,
        cpfCnpj: ensurePaymentCustomerCpf(user.cpf),
        postalCode: (user as any).address?.zipCode || null,
        addressNumber: (user as any).address?.number || null,
        phone: user.phone || null,
      },
      remoteIp: input.remoteIp,
    });

    const existingCard = await PassengerPaymentMethod.findOne({
      passengerUserId: gatewayCustomer.userId,
      provider: provider.name,
      type: "card",
      status: "ACTIVE",
      last4: tokenized.last4 || input.number.slice(-4),
      holderName: input.holderName,
    });
    if (existingCard) {
      const error = new Error("Este cartão já está salvo.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 409;
      error.code = "CARD_ALREADY_SAVED";
      throw error;
    }

    if (input.setAsDefault) {
      await PassengerPaymentMethod.updateMany(
        {
          passengerUserId: gatewayCustomer.userId,
        },
        { $set: { isDefault: false } },
      );
    }

    return PassengerPaymentMethod.create({
      passengerUserId: gatewayCustomer.userId,
      type: "card",
      brand: tokenized.brand || undefined,
      last4: tokenized.last4 || undefined,
      holderName: input.holderName,
      isDefault: !!input.setAsDefault,
      provider: provider.name,
      providerCustomerId: gatewayCustomer.providerCustomerId,
      providerPaymentMethodToken: tokenized.providerPaymentMethodToken,
      label: input.label || null,
      status: "ACTIVE",
    } as any);
  },

  async createPixRidePayment(input: CreatePixPaymentInput) {
    ensureValidObjectId(input.rideId, "Ride inválida.");
    ensureValidObjectId(input.passengerId, "Passageiro inválido.");
    ensurePositivePaymentAmount(input.amount);

    const ride = await Ride.findById(input.rideId).lean();
    if (!ride) {
      const error = new Error("Corrida não encontrada.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 404;
      error.code = "RIDE_NOT_FOUND";
      throw error;
    }

    if (String((ride as any).passengerId || (ride as any)?.rider?.id || "") !== input.passengerId) {
      const error = new Error("Corrida não pertence ao passageiro autenticado.") as Error & { statusCode?: number; code?: string };
      error.statusCode = 403;
      error.code = "RIDE_NOT_OWNED";
      throw error;
    }

    if (ride.friendDriverUserId) {
      throw Object.assign(new Error("Na Corrida Amigo, selecione dinheiro."), {
        statusCode: 422, code: "FRIEND_PAYMENT_UNAVAILABLE",
      });
    }

    const existingPixPayment = await RidePayment.findOne({
      rideId: new mongoose.Types.ObjectId(input.rideId),
      passengerId: new mongoose.Types.ObjectId(input.passengerId),
      billingType: "PIX",
      status: { $in: ["PENDING", "WAITING_PIX_PAYMENT", "AUTHORIZED", "PAID"] },
    }).sort({ createdAt: -1 });
    if (existingPixPayment) {
      return existingPixPayment;
    }

    const policy = await paymentPolicyEngine.resolve({
      cityId: input.cityId,
      productId: input.productId,
      operationId: input.operationId,
    });

    paymentPolicyEngine.assertMethodEnabled(policy, "PIX");

    const provider = createPaymentProvider(policy.provider);
    let gatewayCustomer: { providerCustomerId: string };
    try {
      gatewayCustomer = await this.ensureProviderCustomer({
        userId: input.passengerId,
        provider: provider.name,
      });
    } catch (error) {
      const failure = getPaymentProviderFailure(error);
      await this.persistFailedPixPayment(input, provider.name, failure);
      throw error;
    }

    let providerCharge;
    try {
      providerCharge = await provider.createPixCharge({
        providerCustomerId: gatewayCustomer.providerCustomerId,
        externalReference: input.rideId,
        amount: input.amount,
        description: input.description,
        dueDate: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      });
    } catch (error) {
      const failure = getPaymentProviderFailure(error);
      await this.persistFailedPixPayment(input, provider.name, {
        ...failure,
        providerCustomerId: gatewayCustomer.providerCustomerId,
      });
      throw error;
    }

    const payment = await RidePayment.create({
      rideId: new mongoose.Types.ObjectId(input.rideId),
      passengerId: new mongoose.Types.ObjectId(input.passengerId),
      driverId: input.driverId ? new mongoose.Types.ObjectId(input.driverId) : null,
      provider: provider.name,
      providerPaymentId: providerCharge.providerPaymentId,
      providerCustomerId: gatewayCustomer.providerCustomerId,
      billingType: "PIX",
      status: providerCharge.status,
      grossAmount: input.amount,
      platformCommissionAmount: 0,
      providerFeeAmount: 0,
      driverNetAmount: 0,
      platformNetAmount: 0,
      invoiceUrl: providerCharge.invoiceUrl || null,
      pixPayload: providerCharge.pixPayload || null,
      pixEncodedImage: providerCharge.pixEncodedImage || null,
      pixExpirationDate: providerCharge.pixExpirationDate
        ? new Date(providerCharge.pixExpirationDate)
        : null,
      providerPayload: providerCharge.raw,
    });

    await Ride.findByIdAndUpdate(input.rideId, {
      paymentStatus: providerCharge.status,
      paymentExpiresAt: new Date(
        Date.now() + Number(process.env.RIDE_PAYMENT_TIMEOUT_MS || 5 * 60 * 1000),
      ),
    });

    return payment;
  },

  async persistFailedPixPayment(
    input: CreatePixPaymentInput,
    providerName: string,
    failure: {
      code: string;
      message: string;
      retryable: boolean;
      providerStatus: number | null;
      providerPaymentId: string | null;
      providerErrors: Array<{ code?: string; description?: string }>;
      providerCustomerId?: string;
    },
  ) {
    const payment = await RidePayment.create({
      rideId: new mongoose.Types.ObjectId(input.rideId),
      passengerId: new mongoose.Types.ObjectId(input.passengerId),
      driverId: input.driverId ? new mongoose.Types.ObjectId(input.driverId) : null,
      provider: providerName,
      providerPaymentId: failure.providerPaymentId,
      providerCustomerId: failure.providerCustomerId || null,
      billingType: "PIX",
      status: "FAILED",
      grossAmount: input.amount,
      platformCommissionAmount: 0,
      providerFeeAmount: 0,
      driverNetAmount: 0,
      platformNetAmount: 0,
      failureCode: failure.code,
      failureMessage: "Não foi possível gerar o pagamento Pix.",
      failureRetryable: failure.retryable,
      failedAt: new Date(),
      providerPayload: {
        providerStatus: failure.providerStatus,
        providerErrors: failure.providerErrors,
      },
    });

    await Ride.findByIdAndUpdate(input.rideId, {
      paymentStatus: "FAILED",
      paymentExpiresAt: null,
    });

    return payment;
  },

  async createCardRidePayment(input: CreateCardPaymentInput) {
    ensureValidObjectId(input.rideId, "Ride inválida.");
    ensureValidObjectId(input.passengerId, "Passageiro inválido.");
    const attempt = await this.acquireCardPaymentAttempt(input);

    if (attempt.payment) {
      return attempt.payment;
    }

    try {
      const payment = await this.createCardRidePaymentUnsafe(input);
      await PassengerCardPaymentAttempt.findByIdAndUpdate(attempt.attemptId, {
        $set: {
          status: "COMPLETED",
          paymentId: payment._id,
          updatedAt: new Date(),
        },
      });
      return payment;
    } catch (error) {
      await PassengerCardPaymentAttempt.findByIdAndDelete(attempt.attemptId);
      throw error;
    }
  },

  async acquireCardPaymentAttempt(input: CreateCardPaymentInput) {
    const filter = {
      passengerUserId: new mongoose.Types.ObjectId(input.passengerId),
      rideId: new mongoose.Types.ObjectId(input.rideId),
      operation: "CARD_PAYMENT" as const,
    };
    const existing = await PassengerCardPaymentAttempt.findOne(filter).lean();

    const attemptTimeoutMs = Number(
      process.env.PAYMENT_ATTEMPT_TIMEOUT_MS || 5 * 60 * 1000,
    );
    const attemptIsStale =
      existing?.status === "PROCESSING" &&
      existing.updatedAt.getTime() < Date.now() - attemptTimeoutMs;

    if (existing?.status === "COMPLETED" && existing.paymentId) {
      const payment = await RidePayment.findById(existing.paymentId);
      if (payment && ["PENDING", "AUTHORIZED", "PAID"].includes(payment.status)) {
        return { attemptId: String(existing._id), payment };
      }

      await PassengerCardPaymentAttempt.deleteOne({ _id: existing._id });
    } else if (existing?.status === "PROCESSING" && attemptIsStale) {
      await PassengerCardPaymentAttempt.deleteOne({ _id: existing._id });
    } else if (existing?.status === "PROCESSING") {
      const error = new Error("Já existe um pagamento em processamento para esta corrida.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 409;
      error.code = "PAYMENT_IN_PROGRESS";
      throw error;
    }

    try {
      const created = await PassengerCardPaymentAttempt.create(filter);
      return { attemptId: String(created._id), payment: null };
    } catch (error: any) {
      if (error?.code === 11000) {
        const conflict = new Error("Já existe um pagamento em processamento para esta corrida.") as Error & {
          statusCode?: number;
          code?: string;
        };
        conflict.statusCode = 409;
        conflict.code = "PAYMENT_IN_PROGRESS";
        throw conflict;
      }
      throw error;
    }
  },

  async createCardRidePaymentUnsafe(input: CreateCardPaymentInput) {
    ensureValidObjectId(input.rideId, "Ride inválida.");
    ensureValidObjectId(input.passengerId, "Passageiro inválido.");
    ensurePositivePaymentAmount(input.amount);

    const ride = await Ride.findById(input.rideId).lean();
    if (!ride) {
      const error = new Error("Corrida não encontrada.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 404;
      error.code = "RIDE_NOT_FOUND";
      throw error;
    }

    if (String((ride as any).passengerId || (ride as any)?.rider?.id || "") !== input.passengerId) {
      const error = new Error("Corrida não pertence ao passageiro autenticado.") as Error & { statusCode?: number; code?: string };
      error.statusCode = 403;
      error.code = "RIDE_NOT_OWNED";
      throw error;
    }

    if (ride.friendDriverUserId) {
      throw Object.assign(new Error("Na Corrida Amigo, selecione dinheiro."), {
        statusCode: 422, code: "FRIEND_PAYMENT_UNAVAILABLE",
      });
    }

    const policy = await paymentPolicyEngine.resolve({
      cityId: input.cityId,
      productId: input.productId,
      operationId: input.operationId,
    });

    paymentPolicyEngine.assertMethodEnabled(policy, "CREDIT_CARD");

    const provider = createPaymentProvider(policy.provider);
    const gatewayCustomer = await this.ensureProviderCustomer({
      userId: input.passengerId,
      provider: provider.name,
    });
    const passenger = await User.findById(input.passengerId).lean();
    if (!passenger) {
      throw new Error("Passageiro não encontrado para processar o cartão.");
    }

    let paymentMethodDoc: any = null;
    let providerPaymentMethodToken = "";
    let savedPaymentMethodId = input.savedPaymentMethodId || null;

    if (input.saveCard || savedPaymentMethodId) {
      paymentPolicyEngine.assertSavedCardAllowed(policy);
    }

    if (!savedPaymentMethodId && !input.card) {
      const defaultMethod = await PassengerPaymentMethod.findOne({
        passengerUserId: new mongoose.Types.ObjectId(input.passengerId),
        type: "card",
        status: "ACTIVE",
      }).sort({ isDefault: -1, createdAt: -1 });

      savedPaymentMethodId = defaultMethod ? String(defaultMethod._id) : null;
    }

    if (savedPaymentMethodId) {
      paymentPolicyEngine.assertSavedCardAllowed(policy);
      ensureValidObjectId(savedPaymentMethodId, "Método de pagamento inválido.");

      paymentMethodDoc = await PassengerPaymentMethod.findOne({
        _id: new mongoose.Types.ObjectId(savedPaymentMethodId),
        passengerUserId: new mongoose.Types.ObjectId(input.passengerId),
        type: "card",
        status: "ACTIVE",
      });

      if (!paymentMethodDoc) {
        const error = new Error("Método de pagamento não encontrado.") as Error & {
          statusCode?: number;
          code?: string;
        };
        error.statusCode = 404;
        error.code = "PAYMENT_METHOD_NOT_FOUND";
        throw error;
      }

      providerPaymentMethodToken = String(
        paymentMethodDoc.providerPaymentMethodToken || "",
      ).trim();
    } else {
      const card = assertCardDetails(input.card);

      const tokenized = await provider.tokenizeCard({
        providerCustomerId: gatewayCustomer.providerCustomerId,
        card,
        holderInfo: {
          name: passenger.name || card.holderName,
          email: passenger.email || "",
          cpfCnpj: ensurePaymentCustomerCpf(passenger.cpf),
          postalCode: (passenger as any).address?.zipCode || null,
          addressNumber: (passenger as any).address?.number || null,
          phone: passenger.phone || null,
        },
        remoteIp: input.remoteIp,
      });

      providerPaymentMethodToken = tokenized.providerPaymentMethodToken;

      if (input.saveCard) {
        if (input.setAsDefault) {
          await PassengerPaymentMethod.updateMany(
            {
              passengerUserId: gatewayCustomer.userId,
            },
            { $set: { isDefault: false } },
          );
        }

        paymentMethodDoc = await PassengerPaymentMethod.create({
          passengerUserId: gatewayCustomer.userId,
          type: "card",
          brand: tokenized.brand || undefined,
          last4: tokenized.last4 || undefined,
          holderName: card.holderName,
          isDefault: !!input.setAsDefault,
          provider: provider.name,
          providerCustomerId: gatewayCustomer.providerCustomerId,
          providerPaymentMethodToken: tokenized.providerPaymentMethodToken,
          label: input.label || null,
          status: "ACTIVE",
        } as any);
      }
    }

    if (!providerPaymentMethodToken) {
      const error = new Error("Token do cartão não encontrado.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 422;
      error.code = "VALIDATION_ERROR";
      throw error;
    }

    const externalReference = `tmjapp-card:${input.rideId}`;
    const existingProviderCharge =
      await provider.findPaymentByExternalReference({
        providerCustomerId: gatewayCustomer.providerCustomerId,
        externalReference,
      });
    const providerCharge =
      existingProviderCharge ||
      (await provider.createCardCharge({
        providerCustomerId: gatewayCustomer.providerCustomerId,
        providerPaymentMethodToken,
        externalReference,
        amount: input.amount,
        description: input.description,
        remoteIp: input.remoteIp,
      }));

    const existingPayment = await RidePayment.findOne({
      provider: provider.name,
      providerPaymentId: providerCharge.providerPaymentId,
    });
    if (existingPayment) return existingPayment;

    const payment = await RidePayment.create({
      rideId: new mongoose.Types.ObjectId(input.rideId),
      passengerId: new mongoose.Types.ObjectId(input.passengerId),
      driverId: input.driverId ? new mongoose.Types.ObjectId(input.driverId) : null,
      provider: provider.name,
      providerPaymentId: providerCharge.providerPaymentId,
      providerCustomerId: gatewayCustomer.providerCustomerId,
      paymentMethodId: paymentMethodDoc?._id || null,
      billingType: "CREDIT_CARD",
      status: providerCharge.status,
      grossAmount: input.amount,
      platformCommissionAmount: 0,
      providerFeeAmount: 0,
      driverNetAmount: 0,
      platformNetAmount: 0,
      invoiceUrl: providerCharge.invoiceUrl || null,
      receiptUrl: providerCharge.receiptUrl || null,
      providerPayload: providerCharge.raw,
      paidAt: providerCharge.status === "PAID" ? new Date() : null,
    });

    await this.activateRideAfterPayment(input.rideId, providerCharge.status);
    return payment;
  },

  async activateRideAfterPayment(rideId: string, paymentStatus: string) {
    if (!["PAID", "AUTHORIZED"].includes(paymentStatus)) return null;

    const ride = await Ride.findOneAndUpdate(
      {
        _id: rideId,
        status: "pending",
        paymentStatus: { $in: ["PENDING", "WAITING_PIX_PAYMENT", "AUTHORIZED", "PAID"] },
      },
      {
        $set: {
          paymentStatus,
          paymentExpiresAt: null,
          dispatchStartedAt: new Date(),
        },
      },
      { new: true },
    ).lean();

    if (!ride) return null;
    return rideMatchingService.startDispatch(rideId);
  },

  async cancelRidePayment(input: { rideId: string; passengerId: string }) {
    ensureValidObjectId(input.rideId, "Ride inválida.");
    ensureValidObjectId(input.passengerId, "Passageiro inválido.");

    const payment = await RidePayment.findOne({
      rideId: new mongoose.Types.ObjectId(input.rideId),
      passengerId: new mongoose.Types.ObjectId(input.passengerId),
    }).sort({ createdAt: -1 });

    if (!payment) {
      return { payment: null, canceled: false, reason: "PAYMENT_NOT_FOUND" };
    }

    if (["PAID", "REFUNDED", "CHARGEBACK"].includes(payment.status)) {
      const error = new Error("Pagamento já liquidado e não pode ser cancelado automaticamente.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 422;
      error.code = "PAYMENT_NOT_CANCELABLE";
      throw error;
    }

    if (payment.status === "CANCELED") {
      return {
        payment: { id: String(payment._id), status: payment.status },
        canceled: true,
        reason: "ALREADY_CANCELED",
      };
    }

    const providerPaymentId = String(payment.providerPaymentId || "").trim();
    if (providerPaymentId) {
      try {
        const provider = createPaymentProvider(payment.provider);
        await provider.cancelPayment(providerPaymentId);
      } catch (cause) {
        const error = new Error("Não foi possível cancelar a cobrança no gateway de pagamento.") as Error & {
          statusCode?: number;
          code?: string;
          details?: Record<string, unknown>;
        };
        error.statusCode = 502;
        error.code = "PAYMENT_PROVIDER_CANCEL_FAILED";
        error.details = { provider: payment.provider, cause: (cause as Error)?.message || String(cause) };
        throw error;
      }
    }

    payment.status = "CANCELED";
    payment.paidAt = null;
    await payment.save();

    return {
      payment: { id: String(payment._id), status: payment.status },
      canceled: true,
      reason: providerPaymentId ? "CANCELED_AT_PROVIDER" : "CANCELED_LOCALLY",
    };
  },

  async getRidePaymentStatus(input: { rideId: string; passengerId: string }) {
    ensureValidObjectId(input.rideId, "Ride inválida.");
    ensureValidObjectId(input.passengerId, "Passageiro inválido.");

    const [payment, ride] = await Promise.all([
      RidePayment.findOne({
      rideId: new mongoose.Types.ObjectId(input.rideId),
      passengerId: new mongoose.Types.ObjectId(input.passengerId),
      }).sort({ createdAt: -1 }),
      Ride.findById(input.rideId).select("paymentExpiresAt paymentStatus").lean(),
    ]);

    if (!payment) {
      const error = new Error("Pagamento não encontrado.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 404;
      error.code = "PAYMENT_NOT_FOUND";
      throw error;
    }

    const refreshWindowMs = Number(
      process.env.PAYMENT_PROVIDER_STATUS_REFRESH_MS || 30_000,
    );
    const shouldRefreshProvider =
      payment.providerPaymentId &&
      ["PENDING", "WAITING_PIX_PAYMENT", "AUTHORIZED"].includes(payment.status) &&
      Date.now() - payment.updatedAt.getTime() >= refreshWindowMs;

    if (shouldRefreshProvider) {
      try {
        const provider = createPaymentProvider(payment.provider);
        const providerPayment = await provider.getPayment(payment.providerPaymentId!);
        if (providerPayment.status !== payment.status) {
          payment.status = providerPayment.status;
          payment.providerPayload = providerPayment.raw;
          payment.invoiceUrl = providerPayment.invoiceUrl || payment.invoiceUrl;
          payment.receiptUrl = providerPayment.receiptUrl || payment.receiptUrl;
          payment.paidAt = providerPayment.status === "PAID" ? new Date() : payment.paidAt;
          await payment.save();
          await this.activateRideAfterPayment(String(payment.rideId), providerPayment.status);
        }
      } catch (error) {
        console.warn("[payment-status] provider reconciliation failed", {
          provider: payment.provider,
          providerPaymentId: payment.providerPaymentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      paymentId: String(payment._id),
      rideId: String(payment.rideId),
      provider: payment.provider,
      billingType: payment.billingType,
      status: payment.status,
      ridePaymentStatus: (ride as any)?.paymentStatus || payment.status,
      paymentExpiresAt: (ride as any)?.paymentExpiresAt
        ? (ride as any).paymentExpiresAt.toISOString()
        : null,
      grossAmount: payment.grossAmount,
      pix: payment.billingType === "PIX"
        ? {
            payload: payment.pixPayload || null,
            encodedImage: payment.pixEncodedImage || null,
            expirationDate: payment.pixExpirationDate
              ? payment.pixExpirationDate.toISOString()
              : null,
          }
        : null,
      invoiceUrl: payment.invoiceUrl || null,
      paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
    };
  },

  async getRidePaymentReceipt(input: { rideId: string; passengerId: string }) {
    ensureValidObjectId(input.rideId, "Ride inválida.");
    ensureValidObjectId(input.passengerId, "Passageiro inválido.");

    const [payment, ride] = await Promise.all([
      RidePayment.findOne({
        rideId: new mongoose.Types.ObjectId(input.rideId),
        passengerId: new mongoose.Types.ObjectId(input.passengerId),
      })
        .sort({ createdAt: -1 })
        .lean(),
      Ride.findById(input.rideId).lean(),
    ]);

    if (!payment) {
      const error = new Error("Pagamento não encontrado.") as Error & {
        statusCode?: number;
        code?: string;
      };
      error.statusCode = 404;
      error.code = "PAYMENT_NOT_FOUND";
      throw error;
    }

    return {
      paymentId: String(payment._id),
      rideId: String(payment.rideId),
      provider: payment.provider,
      providerPaymentId: payment.providerPaymentId || null,
      billingType: payment.billingType,
      status: payment.status,
      paidAt: payment.paidAt ? payment.paidAt.toISOString() : null,
      grossAmount: payment.grossAmount,
      platformCommissionAmount: payment.platformCommissionAmount,
      providerFeeAmount: payment.providerFeeAmount,
      driverNetAmount: payment.driverNetAmount,
      platformNetAmount: payment.platformNetAmount,
      originAddress: (ride as any)?.pickup_location?.address || null,
      destinationAddress: (ride as any)?.destination_location?.address || null,
      invoiceUrl: payment.invoiceUrl || null,
      receiptUrl: payment.receiptUrl || null,
    };
  },
};
