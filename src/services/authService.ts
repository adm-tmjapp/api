import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import jwt from "jsonwebtoken";
import User, { IUser } from "../models/User";
import { EmailService } from "./emailService";
import { SmsService } from "./smsService";
import { generateVerificationCode } from "../utils/generateCode";
import { OnboardingService } from "./onboardingService";
import { passengerAppService } from "../v2/services/passengerAppService";
import AdminAuditLog from "../models/AdminAuditLog";
import mongoose from "mongoose";
import { isRegistrationRole, registerWithPolicy, RegistrationError } from "./registrationService";

const dummyPasswordHash = bcrypt.hashSync(randomBytes(32).toString("hex"), 10);

export class AuthService {
  private static readonly emailVerificationCodeTtlMs = 15 * 60 * 1000;
  /* =====================================================
   * Helpers internos
   ===================================================== */

  private static maskCpf(cpf?: string | null) {
    if (!cpf) return null;
    const cleaned = cpf.replace(/\D/g, "");
    if (cleaned.length !== 11) return null;
    return `${cleaned.slice(0, 3)}.***.***-${cleaned.slice(-2)}`;
  }

  private static updateAuthStatus(user: IUser) {
    if (user.emailVerified) {
      user.authStatus = "ACTIVE";
      return;
    }

    user.authStatus = "PENDING_EMAIL";
  }

  private static maskEmail(email?: string | null) {
    if (!email || !email.includes("@")) return null;
    const [local, domain] = email.toLowerCase().split("@", 2);
    return `${local.slice(0, 2)}***@${domain}`;
  }

  private static async recordPasswordResetAudit(input: {
    action: string;
    user?: IUser | null;
    email?: string | null;
    targetType?: string;
    details?: Record<string, unknown>;
  }) {
    try {
      await AdminAuditLog.create({
        action: input.action,
        targetType: input.targetType || (input.user?.role === "driver" ? "driver" : "password_reset"),
        targetId: input.user ? String(input.user._id) : undefined,
        details: {
          emailMasked: this.maskEmail(input.email || input.user?.email),
          source: "PUBLIC_AUTH",
          ...input.details,
        },
      });
    } catch (error) {
      console.warn("[AuthService] password reset audit failed", {
        action: input.action,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private static generateToken(user: IUser) {
    return jwt.sign(
      {
        id: user._id,
        role: user.role,
        authStatus: user.authStatus,
      },
      process.env.JWT_SECRET!,
      { expiresIn: "7d" }
    );
  }

  private static async buildAuthResponse(user: IUser) {
    let onboardingStatus = null;

    if (user.role === "driver" || user.role === "admin") {
      onboardingStatus = await OnboardingService.buildDriverOnboarding(user);
    } else if (user.role === "passenger") {
      onboardingStatus = await passengerAppService.getOnboardingStatus(
        String(user._id),
      );
    }

    return {
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        authStatus: user.authStatus,
        emailVerified: user.emailVerified,
        phoneVerified: user.phoneVerified,
        cpfMasked: this.maskCpf(user.cpf),
      },
      onboardingStatus,
    };
  }

  /* =====================================================
   * Auth
   ===================================================== */

  static async register(input: {
    name: string;
    email: string;
    phone: string;
    password: string;
    role: "passenger" | "driver" | "admin";
  }) {
    const name = input.name?.trim();
    const email = input.email?.trim().toLowerCase();
    const phone = input.phone?.trim();
    const password = input.password;
    const role = input.role;

    if (!name || !email || !phone || !password || !role) {
      throw new Error("Todos os campos são obrigatórios");
    }

    const existingEmail = await User.findOne({ email });
    if (existingEmail) {
      throw new Error("E-mail já cadastrado");
    }

    const existingPhone = await User.findOne({ phone });
    if (existingPhone) {
      throw new Error("Telefone já cadastrado");
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await User.create({
      name,
      email,
      phone,
      password: hashedPassword,
      role,
      phoneVerified: true,
      authStatus: role === "driver" ? "PENDING_EMAIL" : "ACTIVE",
    });

    const token = this.generateToken(user);
    const authPayload = await this.buildAuthResponse(user);

    return {
      token,
      ...authPayload,
    };
  }

  static async registerWithInvite(input: {
    name: string;
    email: string;
    phone: string;
    password: string;
    role: unknown;
    inviteCode?: unknown;
  }) {
    if (!isRegistrationRole(input.role)) {
      throw new RegistrationError(400, "INVALID_ROLE", "Perfil de cadastro inválido.");
    }
    if ([input.name, input.email, input.phone, input.password].some(value => typeof value !== "string")) {
      throw new RegistrationError(400, "INVALID_FIELDS", "Preencha os campos do cadastro.");
    }
    const name = input.name.trim();
    const email = input.email?.trim().toLowerCase();
    const phone = input.phone?.trim();
    const password = input.password;
    const role = input.role;

    if (!name || !email || !phone || !password || !role) {
      throw new RegistrationError(400, "INVALID_FIELDS", "Todos os campos são obrigatórios");
    }

    const userId = new mongoose.Types.ObjectId();
    const user = await registerWithPolicy(role, input.inviteCode, userId, async session => {
      const existingEmail = await User.findOne({ email }).session(session ?? null);
      if (existingEmail) throw new RegistrationError(409, "EMAIL_IN_USE", "E-mail já cadastrado");
      const existingPhone = await User.findOne({ phone }).session(session ?? null);
      if (existingPhone) throw new RegistrationError(409, "PHONE_IN_USE", "Telefone já cadastrado");
      const hashedPassword = await bcrypt.hash(password, 10);
      return new User({
        _id: userId,
        name, email, phone, password: hashedPassword, role,
        phoneVerified: true,
        authStatus: role === "driver" ? "PENDING_EMAIL" : "ACTIVE",
      }).save({ session });
    });

    const token = this.generateToken(user);
    const authPayload = await this.buildAuthResponse(user);

    return {
      token,
      ...authPayload,
    };
  }

  static async login(input: {
    identifier: string;
    password: string;
    checkAccount: (accountId: string) => void;
  }) {
    const user = await User.findOne({
      $or: [{ email: input.identifier }, { phone: input.identifier }],
    });

    if (user) input.checkAccount(String(user._id));

    // Missing users take the same password verification path as other failed logins.
    const passwordMatch = await bcrypt.compare(input.password, user?.password ?? dummyPasswordHash);
    if (!user || !passwordMatch) {
      throw new Error("Credenciais inválidas");
    }
    if (user.authStatus === "BLOCKED") {
      throw new Error("Usuário bloqueado");
    }

    const token = this.generateToken(user);
    const authPayload = await this.buildAuthResponse(user);
    return {
      token,
      ...authPayload,
    };
  }

  static async logout(_userId?: string) {
    return {
      success: true,
      message: "Logout realizado com sucesso.",
    };
  }

  static async onboardingStatus(userId: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");
    if (user.role === "driver" || user.role === "admin") {
      return OnboardingService.buildDriverOnboarding(user);
    }

    if (user.role === "passenger") {
      return passengerAppService.getOnboardingStatus(String(user._id));
    }

    return null;
  }

  /* =====================================================
   * Forgot Password
   ===================================================== */

  static async forgotPassword(email: string) {
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) return;

    const user = await User.findOne({ email: normalizedEmail });
    await this.recordPasswordResetAudit({
      action: "PASSWORD_RESET_REQUESTED",
      user,
      email: normalizedEmail,
      details: { outcome: user ? "USER_FOUND" : "NO_MATCH", channel: "EMAIL" },
    });
    if (!user) return;

    const code = generateVerificationCode(6);

    user.resetValidation = {
      email: user.email,
      code,
      status: "pending",
      sentAt: new Date(),
    } as any;

    await user.save();
    await this.recordPasswordResetAudit({
      action: "PASSWORD_RESET_CODE_GENERATED",
      user,
      details: { channel: "EMAIL", expiresInMinutes: 15 },
    });

    try {
      const result = await EmailService.sendPasswordReset(user.email, code);
      await this.recordPasswordResetAudit({
        action: "PASSWORD_RESET_EMAIL_SENT",
        user,
        details: { channel: "EMAIL", provider: "SMTP", messageId: result.messageId },
      });
    } catch (error) {
      await this.recordPasswordResetAudit({
        action: "PASSWORD_RESET_EMAIL_FAILED",
        user,
        details: { channel: "EMAIL", provider: "SMTP", retryable: true },
      });
      user.resetValidation = undefined as any;
      await user.save();
      throw error;
    }
  }

  static async verifyResetCode(email: string, code: string) {
    const normalizedEmail = email?.trim().toLowerCase();
    const normalizedCode = code?.trim();
    const user = await User.findOne({ email: normalizedEmail });

    if (!user || !user.resetValidation || user.resetValidation.code !== normalizedCode) {
      await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_CODE_INVALID", user, email: normalizedEmail, details: { channel: "EMAIL" } });
      throw new Error("Código inválido");
    }
    if (this.isResetCodeExpired(user.resetValidation.sentAt)) {
      await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_CODE_EXPIRED", user, details: { channel: "EMAIL" } });
      throw new Error("Código inválido");
    }

    user.resetValidation.status = "verified";
    await user.save();
    await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_CODE_VERIFIED", user, details: { channel: "EMAIL" } });
  }

  static async resetPassword(email: string, code: string, newPassword: string) {
    const normalizedEmail = email?.trim().toLowerCase();
    const normalizedCode = code?.trim();
    const user = await User.findOne({ email: normalizedEmail });

    if (!user || !user.resetValidation || user.resetValidation.code !== normalizedCode) {
      await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_CODE_INVALID", user, email: normalizedEmail, details: { channel: "EMAIL" } });
      throw new Error("Código inválido");
    }
    if (this.isResetCodeExpired(user.resetValidation.sentAt)) {
      await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_CODE_EXPIRED", user, details: { channel: "EMAIL" } });
      throw new Error("Código inválido");
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetValidation = undefined as any;
    await user.save();
    await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_COMPLETED", user, details: { channel: "EMAIL" } });

    try {
      const result = await EmailService.sendPasswordChanged(user.email);
      await this.recordPasswordResetAudit({
        action: "PASSWORD_CHANGED_EMAIL_SENT",
        user,
        details: { channel: "EMAIL", provider: "SMTP", messageId: result.messageId },
      });
    } catch (error) {
      await this.recordPasswordResetAudit({
        action: "PASSWORD_CHANGED_EMAIL_FAILED",
        user,
        details: { channel: "EMAIL", provider: "SMTP", retryable: true },
      });
      console.warn("[AuthService.resetPassword] confirmation e-mail not sent", {
        userId: String(user._id),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private static isResetCodeExpired(sentAt?: Date) {
    if (!sentAt) return true;
    return Date.now() - new Date(sentAt).getTime() > 15 * 60 * 1000;
  }

  /* =====================================================
   * Email Verification
   ===================================================== */

  static async sendEmailVerification(userId: string) {
    await EmailService.sendVerificationCode(userId);
  }

  // Wrappers with controller-expected names
  static async sendEmailVerificationCode(userId: string) {
    await this.sendEmailVerification(userId);

    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");

    return {
      channel: "EMAIL",
      sentTo: user.email,
      sentAt: user.emailValidation?.sentAt || null,
    };
  }

  static async verifyEmailCode(userId: string, code: string) {
    const user = await User.findById(userId);

    if (!user || !user.emailValidation || user.emailValidation.code !== code) {
      throw new Error("Código inválido");
    }

    if (
      !user.emailValidation.sentAt ||
      Date.now() - new Date(user.emailValidation.sentAt).getTime() > this.emailVerificationCodeTtlMs
    ) {
      throw new Error("Código expirado. Solicite um novo código.");
    }

    user.emailValidation.status = "verified";
    user.emailVerified = true;
    user.phoneVerified = true;
    user.phoneValidation = undefined;

    this.updateAuthStatus(user);
    await user.save();

    if (!user.welcomeEmailSentAt) {
      try {
        const result = await EmailService.sendWelcomeEmail(user);
        user.welcomeEmailSentAt = new Date();
        await user.save();
        await this.recordPasswordResetAudit({
          action: "WELCOME_EMAIL_SENT",
          user,
          targetType: "user",
          details: { channel: "EMAIL", provider: "SMTP", messageId: result.messageId },
        });
      } catch (error) {
        await this.recordPasswordResetAudit({
          action: "WELCOME_EMAIL_FAILED",
          user,
          targetType: "user",
          details: { channel: "EMAIL", provider: "SMTP", retryable: true },
        });
        console.warn("[AuthService.verifyEmailCode] welcome e-mail not sent", {
          userId: String(user._id),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  static async verifyEmail(userId: string, code: string) {
    await this.verifyEmailCode(userId, code);

    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");

    const token = this.generateToken(user);
    const authPayload = await this.buildAuthResponse(user);

    return {
      token,
      ...authPayload,
    };
  }

  /* =====================================================
   * Phone (SMS) Verification
   ===================================================== */

  static async sendPhoneVerification(userId: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");

    const code = generateVerificationCode(6);

    user.phoneValidation = {
      phone: user.phone,
      code,
      status: "pending",
      sentAt: new Date(),
    };

    await user.save();

    await SmsService.sendCode(user.phone, code, userId);
  }

  static async sendPhoneVerificationCode(userId: string) {
    await this.sendPhoneVerification(userId);

    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");

    return {
      channel: "PHONE",
      sentTo: user.phone,
      sentAt: user.phoneValidation?.sentAt || null,
    };
  }

  static async verifyPhoneCode(userId: string, code: string) {
    const user = await User.findById(userId);

    if (!user || !user.phoneValidation || user.phoneValidation.code !== code) {
      throw new Error("Código inválido");
    }

    user.phoneValidation.status = "verified";
    user.phoneVerified = true;

    this.updateAuthStatus(user);
    await user.save();
  }

  static async verifyPhone(userId: string, code: string) {
    await this.verifyPhoneCode(userId, code);

    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");

    const token = this.generateToken(user);
    const authPayload = await this.buildAuthResponse(user);

    return {
      token,
      ...authPayload,
    };
  }

  static async resendCode(userId: string, type: string) {
    const user = await User.findById(userId);
    if (!user) throw new Error("Usuário não encontrado");

    if (type === "EMAIL") {
      return this.sendEmailVerificationCode(userId);
    }

    if (type === "PHONE") {
      return this.sendPhoneVerificationCode(userId);
    }

    if (type === "RESET_PASSWORD") {
      const code = generateVerificationCode(6);
      user.resetValidation = {
        email: user.email,
        code,
        status: "pending",
        sentAt: new Date(),
      } as any;
      await user.save();
      try {
        const result = await EmailService.sendPasswordReset(user.email, code);
        await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_EMAIL_SENT", user, details: { channel: "EMAIL", provider: "SMTP", messageId: result.messageId, resent: true } });
        return result;
      } catch (error) {
        await this.recordPasswordResetAudit({ action: "PASSWORD_RESET_EMAIL_FAILED", user, details: { channel: "EMAIL", provider: "SMTP", retryable: true, resent: true } });
        user.resetValidation = undefined as any;
        await user.save();
        throw error;
      }
    }

    throw new Error("Tipo inválido");
  }
}

export default AuthService;
