const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test, after } = require("node:test");
const ts = require("typescript");
const express = require("express");

function load(path, dependencies) {
  const source = readFileSync(join(__dirname, "../src", path), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018, esModuleInterop: true },
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled.outputText)(id => {
    if (Object.hasOwn(dependencies, id)) return dependencies[id];
    if (id === "node:crypto" || id === "express") return require(id);
    throw new Error("Dependency not simulated: " + id);
  }, mod, mod.exports);
  return mod.exports;
}

const legacy = [];
const messages = [];
const audits = [];
const invites = [];
const rolePolicies = {
  driver: { mode: "invite_only", revision: 1 },
  passenger: { mode: "paused", revision: 2 },
};
const db = {
  startSession: async () => ({
    withTransaction: async (fn) => fn(), endSession: async () => {},
  }),
  isValidObjectId: value => /^[a-f0-9]{24}$/.test(value),
};
const matches = (record, predicate) => Object.entries(predicate).every(([key, value]) =>
  value instanceof Object && "$gt" in value ? record[key] > value.$gt : record[key] === value
);
const Invite = {
  findOne: (query) => ({ lean: async () => invites.find(row => matches(row, query)) }),
  findOneAndUpdate: (query, patch) => ({ then(resolve) {
    const row = invites.find(item => matches(item, query));
    if (row) Object.assign(row, patch.$set);
    resolve(row);
  } }),
  updateOne: async (query, patch) => {
    const row = invites.find(item => matches(item, query));
    if (row) Object.assign(row, patch.$set);
    return { modifiedCount: Number(!!row) };
  },
};
const Policy = { findById(role) {
  return { session() { return this; }, lean: async () => rolePolicies[role] };
} };
const Audit = { create: async rows => { audits.push(...rows); } };
const adminId = "abcdefabcdefabcdefabcdef";
const mockUser = { exists: async (query) =>
  query._id === adminId && query.role === "admin" && query.authStatus === "ACTIVE"
};
const reg = load("services/registrationService.ts", {
  mongoose: db, "../models/AdminAuditLog": Audit, "../models/RegistrationInvite": Invite,
  "../models/RegistrationPolicy": { __esModule: true, default: Policy,
    registrationRoles: ["passenger", "driver"], registrationModes: ["open", "paused", "invite_only"] },
  "../models/User": mockUser,
});
const template = load("services/registrationEmailTemplateService.ts", {
  mongoose: db, "../models/AdminAuditLog": Audit,
  "../models/RegistrationEmailTemplate": { findById: () => ({ lean: async () => null }) },
  "./registrationService": reg,
});
const smtp = load("services/registrationInviteEmailService.ts", {
  mongoose: db, "../models/AdminAuditLog": Audit, "../models/RegistrationInvite": Invite,
  "../config/mail": { tmjMailIdentity: { name: "QA", address: "robot@example.invalid" },
    mailTransporter: { sendMail: async mail => { messages.push(mail); return { accepted: [mail.to.address] }; } } },
  "./registrationEmailTemplateService": template, "./registrationService": reg,
});
const controller = load("controllers/authController.ts", {
  "../services/authService": {
    register: async input => { legacy.push(input.role); return { lane: "legacy-auth" }; },
    registerWithInvite: async input => reg.registerWithPolicy(input.role, input.inviteCode,
      "f".repeat(24), async () => ({ lane: "invite-auth" })),
  },
  "../middlewares/loginGuard": { createLoginGuard: () => ({}), LoginThrottledError: class extends Error {} },
  "../services/registrationService": reg,
}).default;
const users = load("routes/userRoutes.ts", {
  "../controllers/authController": controller, "../services/registrationService": reg,
  "../controllers/userController": { UserController: { createUser: (req, res) =>
    res.status(201).json({ lane: "legacy-users" }),
  } },
}).default;
const routes = load("v2/routes/registrationRoutes.ts", {
  "../../services/registrationService": reg, "../../services/registrationEmailTemplateService": template,
  "../../services/registrationInviteEmailService": smtp,
});
function seed(role, code) {
  const row = { _id: String(invites.length + 1).padStart(24, "0"), role, codeHash: reg.codeHash(code),
    expiresAt: new Date(Date.now() + 100000), revokedAt: null, usedAt: null, emailStatus: null };
  invites.push(row);
  return row;
}
let server, base;
async function http(method, path, body) {
  const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return [response.status, await response.json()];
}
after(() => new Promise(resolve => server?.close(resolve) ?? resolve()));

test("UPD-404 preserves legacy registration by default and isolates invite-only driver by profile", async () => {
  const app = express();
  app.use(express.json());
  app.post("/api/auth/register", controller.register.bind(controller));
  app.post("/api/v2/auth/register", controller.register.bind(controller));
  app.use("/api/users", users);
  app.use("/api/v2/auth/registration", routes.publicRegistrationRoutes);
  app.use("/api/v2/admin/registration", (req, _, next) => { req.user = { id: adminId }; next(); },
    routes.adminRegistrationRoutes); // Authentication gate is already covered by the real integration suite.
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = "http://127.0.0.1:" + server.address().port;
  delete process.env.TMJ_REGISTRATION_INVITE_PROFILES;
  delete process.env.TMJ_INVITE_EMAIL_ENABLED;
  for (const path of ["/api/auth/register", "/api/v2/auth/register"]) {
    for (const role of ["driver", "passenger"]) {
      const [status, body] = await http("POST", path, { role });
      assert.equal(status, 201);
      assert.equal(body.lane, "legacy-auth");
    }
  }
  assert.equal((await http("POST", "/api/users/users", { role: "driver" }))[1].lane, "legacy-users");
  assert.equal((await http("GET", "/api/v2/auth/registration/driver"))[0], 404);
  assert.equal((await http("POST", "/api/v2/admin/registration/driver/invite-email/send", {}))[0], 404);
  process.env.TMJ_REGISTRATION_INVITE_PROFILES = "driver";
  assert.equal((await http("GET", "/api/v2/auth/registration/driver"))[1].data.mode, "invite_only");
  assert.equal((await http("GET", "/api/v2/auth/registration/passenger"))[0], 404);
  assert.equal((await http("POST", "/api/v2/auth/register", { role: "passenger" }))[1].lane, "legacy-auth");
  for (const path of ["/api/auth/register", "/api/v2/auth/register", "/api/users/users"]) {
    assert.equal((await http("POST", path, { role: "driver" }))[1].code, "INVITE_REQUIRED");
  }
  const valid = "A1".repeat(12);
  const wrongProfile = "B2".repeat(12);
  seed("driver", valid);
  seed("passenger", wrongProfile);
  for (const inviteCode of ["simulated-invalid", wrongProfile]) {
    assert.equal((await http("POST", "/api/v2/auth/register", { role: "driver", inviteCode }))[1].code, "INVITE_INVALID");
  }
  assert.equal((await http("POST", "/api/v2/auth/register", { role: "driver", inviteCode: valid }))[1].lane, "invite-auth");
  assert.equal((await http("POST", "/api/v2/auth/register", { role: "driver", inviteCode: valid }))[1].code, "INVITE_INVALID");
  assert.equal(legacy.length, 5);
  assert.equal(messages.length, 0);
});
test("UPD-404 simulated mail requires enabled, both profile links and review; accepted once and logged", async () => {
  process.env.TMJ_REGISTRATION_INVITE_PROFILES = "driver";
  delete process.env.TMJ_INVITE_EMAIL_ENABLED;
  const code = "C3".repeat(12);
  const row = seed("driver", code);
  const input = { email: "test-recipient@example.invalid", name: "Pessoa fictícia", code };
  const root = "/api/v2/admin/registration/driver/invite-email/";
  assert.equal((await http("POST", root + "send", input))[1].code, "INVITE_EMAIL_DISABLED");
  Object.assign(process.env, {
    TMJ_INVITE_EMAIL_ENABLED: "true", MAIL_HOST: "smtp.invalid",
    MAIL_USER: "fixture", MAIL_PASS: "fixture", JWT_SECRET: "fixture-test-only",
    TMJ_DRIVER_GOOGLE_PLAY_URL: "https://play.google.com/store/apps/details?id=br.test.driver",
  });
  delete process.env.TMJ_DRIVER_APP_STORE_URL;
  const [, blocked] = await http("POST", root + "preview", input);
  assert.equal(blocked.data.canSend, false);
  assert.equal(messages.length, 0);
  process.env.TMJ_DRIVER_APP_STORE_URL = "https://apps.apple.com/br/app/test-driver/id123";
  const [, ready] = await http("POST", root + "preview", input);
  assert.equal(ready.data.canSend, true);
  assert.equal(messages.length, 0);
  const reviewToken = ready.data.reviewToken;
  const submitted = { ...input, reviewToken };
  assert.equal((await http("POST", root + "send", { ...submitted, email: "other@example.invalid" }))[1].code, "INVITE_EMAIL_REVIEW_REQUIRED");
  const results = await Promise.all([http("POST", root + "send", submitted), http("POST", root + "send", submitted)]);
  assert.equal(results.filter(result => result[0] === 200).length, 1);
  assert.equal(messages.length, 1);
  assert.equal(audits.length, 1);
  assert.equal(row.emailStatus, "sent");
  assert.equal(row.usedAt, null);
  assert.match(messages[0].subject, /Motorista/);
  assert.match(messages[0].text, /br\.test\.driver/);
  assert.match(messages[0].text, /id123/);
  assert.match(messages[0].text, new RegExp(code));
  assert.doesNotMatch(JSON.stringify(audits[0]), /example\.invalid/);
});

test("UPD-565 production release remains OFF despite stale profile and email flags", async t => {
  const keys = ["NODE_ENV", "TMJ_REGISTRATION_INVITE_PROFILES", "TMJ_INVITE_EMAIL_ENABLED"];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  });
  Object.assign(process.env, {
    NODE_ENV: "production",
    TMJ_REGISTRATION_INVITE_PROFILES: "driver,passenger",
    TMJ_INVITE_EMAIL_ENABLED: "true",
  });
  const initial = { invites: invites.length, messages: messages.length, audits: audits.length };
  for (const role of ["driver", "passenger"]) {
    const publicMode = await http("GET", "/api/v2/auth/registration/" + role);
    assert.equal(publicMode[0], 404);
    assert.equal(publicMode[1].code, "REGISTRATION_FEATURE_OFF");
    const admin = "/api/v2/admin/registration/" + role;
    for (const [method, suffix, body] of [
      ["GET", "", undefined], ["PUT", "", { mode: "invite_only", revision: 1 }],
      ["POST", "/invites", { quantity: 1 }],
      ["POST", "/invite-email/preview", {}], ["POST", "/invite-email/send", {}],
    ]) {
      const [status, result] = await http(method, admin + suffix, body);
      assert.equal(status, 404);
      assert.equal(result.code, "REGISTRATION_FEATURE_OFF");
    }
    for (const path of ["/api/auth/register", "/api/v2/auth/register"]) {
      const [status, result] = await http("POST", path, { role });
      assert.equal(status, 201);
      assert.equal(result.lane, "legacy-auth");
    }
    const [status, result] = await http("POST", "/api/users/users", { role });
    assert.equal(status, 201);
    assert.equal(result.lane, "legacy-users");
  }
  assert.deepEqual({ invites: invites.length, messages: messages.length, audits: audits.length }, initial);
});
