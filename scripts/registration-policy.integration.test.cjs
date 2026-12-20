const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { test, before, after } = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");

const uri = process.env.TMJ_REGISTRATION_TEST_MONGO || "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[A-Za-z0-9_-]+$/.test(uri)) {
  throw new Error("Provide TMJ_REGISTRATION_TEST_MONGO pointing exclusively to a local test replica set, without a database name.");
}

process.env.TMJ_REGISTRATION_INVITE_PROFILES = "driver,passenger";
process.env.JWT_SECRET = randomBytes(32).toString("hex");
const firebase = require.resolve("../dist/config/firebase");
require.cache[firebase] = { id: firebase, filename: firebase, loaded: true, exports: { default: {} } };

const Invite = require("../dist/models/RegistrationInvite").default;
const Policy = require("../dist/models/RegistrationPolicy").default;
const User = require("../dist/models/User").default;
const Audit = require("../dist/models/AdminAuditLog").default;

let server, address, admin, formerAdmin;
const as = (user, role = user.role) => jwt.sign({ id: String(user._id), role }, process.env.JWT_SECRET);
const path = (role) => "/api/v2/admin/registration/" + role;
const fixture = (role, extra = {}) => ({
  name: "Conta fictícia", email: randomUUID() + "@example.invalid",
  phone: "81" + randomBytes(8).toString("hex"), password: randomBytes(12).toString("hex"), role, ...extra,
});
async function call(url, method = "GET", data, token) {
  const res = await fetch(address + url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
}
async function save(role, mode) {
  const old = await call(path(role), "GET", undefined, as(admin));
  assert.equal(old.status, 200);
  return call(path(role), "PUT", { mode, revision: old.body.data.revision }, as(admin));
}
async function issue(role, quantity = 1) {
  const result = await call(path(role) + "/invites", "POST", { quantity }, as(admin));
  assert.equal(result.status, 201, JSON.stringify(result));
  return result.body.data.codes;
}
const register = (role, extra, route = "/api/v2/auth/register") => call(route, "POST", fixture(role, extra));

before(async () => {
  await mongoose.connect(uri, { dbName: "tmj_registration_test_" + randomUUID().replaceAll("-", ""), serverSelectionTimeoutMS: 8000 });
  await Promise.all([Invite.init(), Policy.init(), User.init(), Audit.init()]);
  admin = await User.create({ ...fixture("admin"), authStatus: "ACTIVE" });
  formerAdmin = await User.create({ ...fixture("passenger"), authStatus: "ACTIVE" });
  const app = express();
  app.use(express.json());
  app.use("/api/v2/auth", require("../dist/v2/routes/authV2Routes").default);
  app.use("/api/v2/admin", require("../dist/v2/routes/adminV2Routes").default);
  app.use("/api/auth", require("../dist/routes/authRoutes").default);
  app.use("/api/users", require("../dist/routes/userRoutes").default);
  // Proof server for optionally loading the admin UI using the same fixture.
  app.use((req, res) => res.status(404).json({ success: false }));
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  address = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test("defaults are paused and enforced on current and legacy public registration routes", async () => {
  const pub = await call("/api/v2/auth/registration/passenger");
  assert.deepEqual(pub.body.data, { role: "passenger", mode: "paused" });
  assert.equal(pub.cache, "no-store");
  for (const route of ["/api/v2/auth/register", "/api/auth/register", "/api/users/users"]) {
    assert.equal((await register("passenger", {}, route)).body.code, "REGISTRATION_PAUSED");
  }
  assert.equal((await register("admin")).body.code, "INVALID_ROLE");
});

test("only currently active admins can change mode; opening one profile does not affect the other", async () => {
  assert.equal((await call(path("passenger"), "PUT", {mode: "open", revision: 0})).status, 401);
  assert.equal((await call(path("passenger"), "PUT", {mode: "open", revision: 0}, as(formerAdmin))).status, 403);
  assert.equal((await call(path("passenger"), "PUT", {mode: "open", revision: 0}, as(formerAdmin, "admin"))).status, 403);
  assert.equal((await save("passenger", "unknown")).status, 400);
  assert.equal((await save("passenger", "open")).status, 200);
  assert.equal((await call(path("passenger"), "PUT", {mode: "paused", revision: 0}, as(admin))).status, 409);
  const passenger = await register("passenger");
  assert.equal(passenger.status, 201, JSON.stringify(passenger));
  assert.equal(passenger.body.user.role, "passenger");
  assert.equal((await register("driver")).body.code, "REGISTRATION_PAUSED");
  assert.ok(await Audit.exists({
    action: "registration.mode.changed",
    adminUserId: admin._id,
    targetId: "passenger",
    "details.previousMode": "paused",
    "details.nextMode": "open",
    "details.revision": 1,
  }));
  assert.ok(await User.exists({ _id: passenger.body.user.id }));
});

test("two simultaneous redemptions of one code create exactly one user", async () => {
  assert.equal((await save("passenger", "invite_only")).status, 200);
  assert.equal((await save("driver", "invite_only")).status, 200);
  assert.equal((await register("passenger")).body.code, "INVITE_REQUIRED");
  const [code] = await issue("passenger");
  assert.equal((await register("passenger", { inviteCode: "F".repeat(24) })).body.code, "INVITE_INVALID");
  assert.equal((await register("driver", { inviteCode: code })).body.code, "INVITE_INVALID");
  const responses = await Promise.all([
    register("passenger", { inviteCode: code.toLowerCase() }),
    register("passenger", { inviteCode: code }, "/api/users/users")
  ]);
  assert.deepEqual(responses.map(result => result.status).sort(), [201, 403], JSON.stringify(responses));
  const list = await call(path("passenger") + "/invites", "GET", undefined, as(admin));
  assert.equal(list.body.data.used, 1);
  assert.equal(list.body.data.available, 0);
  assert.ok(!JSON.stringify(list).includes(code));
  assert.ok(!JSON.stringify(list).includes("codeHash"));
});

test("duplicate email leaves invite usable; driver remains pending email; pause does not consume codes", async () => {
  const [code] = await issue("driver");
  assert.equal((await register("driver", { inviteCode: code, email: admin.email })).status, 409);
  assert.equal((await save("driver", "paused")).status, 200);
  assert.equal((await register("driver", { inviteCode: code })).body.code, "REGISTRATION_PAUSED");
  assert.equal((await save("driver", "invite_only")).status, 200);
  const created = await register("driver", { inviteCode: code });
  assert.equal(created.status, 201, JSON.stringify(created));
  const user = await User.findById(created.body.user.id);
  assert.equal(user.authStatus, "PENDING_EMAIL");
  assert.equal(user.role, "driver");
  assert.equal((await register("driver", { inviteCode: code })).body.code, "INVITE_INVALID");
});

test("expired and revoked invites are rejected without affecting other codes", async () => {
  const [expire, revoke, valid] = await issue("passenger", 3);
  await Invite.updateOne({ role: "passenger", codeSuffix: expire.slice(-4) }, { expiresAt: new Date(0) });
  const inv = await Invite.findOne({ role: "passenger", codeSuffix: revoke.slice(-4) });
  assert.equal((await call(path("passenger") + "/invites/" + inv.id, "DELETE", undefined, as(admin))).status, 200);
  assert.equal((await register("passenger", { inviteCode: expire })).body.code, "INVITE_INVALID");
  assert.equal((await register("passenger", { inviteCode: revoke })).body.code, "INVITE_INVALID");
  assert.equal((await register("passenger", { inviteCode: valid })).status, 201);
});

const templates = role => path(role) + "/email-template";
test("email templates require an active admin and default independently by role", async () => {
  const endpoint = templates("passenger");
  for (const [method, url, body] of [
    ["GET", endpoint, undefined], ["PUT", endpoint, { subject: "x" }], ["POST", endpoint + "/preview", { subject: "x" }],
  ]) {
    assert.equal((await call(url, method, body)).status, 401);
    assert.equal((await call(url, method, body, as(formerAdmin, "admin"))).status, 403);
  }
  const passenger = await call(endpoint, "GET", undefined, as(admin));
  const driver = await call(templates("driver"), "GET", undefined, as(admin));
  assert.equal(passenger.cache, "no-store");
  assert.equal(passenger.body.data.revision, 0);
  assert.equal(driver.body.data.role, "driver");
  assert.equal(driver.body.data.revision, 0);
});

test("preview renders sample only, validates store destinations and does not write", async () => {
  const endpoint = templates("passenger");
  const settings = (await call(endpoint, "GET", undefined, as(admin))).body.data;
  const count = await Invite.countDocuments();
  const audits = await Audit.countDocuments();
  process.env.TMJ_PASSENGER_GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=org.tmj.example&referrer=ignored";
  process.env.TMJ_PASSENGER_APP_STORE_URL = "https://invalid.example/br/app/tmj/id1234";
  const draft = { subject: "Teste {{perfil}}", body: settings.body, code: "NOT-A-SAMPLE", recipient: "outside@example.invalid" };
  const preview = await call(endpoint + "/preview", "POST", draft, as(admin));
  assert.equal(preview.status, 200);
  assert.equal(preview.body.data.subject, "Teste Passageiro");
  assert.equal(preview.body.data.sample, true);
  assert.deepEqual(preview.body.data.parts.find(p => p.kind === "code"), { kind: "code", value: "TMJ-EXEMPLO" });
  assert.equal(preview.body.data.stores[0].url, "https://play.google.com/store/apps/details?id=org.tmj.example");
  assert.equal(preview.body.data.stores[1].url, null);
  assert.equal(await Invite.countDocuments(), count);
  assert.equal(await Audit.countDocuments(), audits);
  assert.equal((await call(endpoint, "GET", undefined, as(admin))).body.data.subject, settings.subject);
  assert.equal((await call(endpoint + "/preview", "POST", { ...draft, body: settings.body.replace("{{codigo}}", "") }, as(admin))).status, 400);
  assert.equal((await call(endpoint + "/preview", "POST", { ...draft, subject: "{{unknown}}" }, as(admin))).status, 400);
  assert.equal((await call(endpoint + "/preview", "POST", { ...draft, subject: "Linha 1\nLinha 2" }, as(admin))).status, 400);
});

test("saving persists one revision, rejects stale changes and audits without storing the message", async () => {
  const endpoint = templates("passenger");
  const initial = (await call(endpoint, "GET", undefined, as(admin))).body.data;
  const draft = { subject: "Convite exclusivo {{perfil}}", body: initial.body, revision: 0 };
  const results = await Promise.all([call(endpoint, "PUT", draft, as(admin)), call(endpoint, "PUT", draft, as(admin))]);
  assert.deepEqual(results.map(res => res.status).sort(), [200, 409], JSON.stringify(results));
  const saved = (await call(endpoint, "GET", undefined, as(admin))).body.data;
  assert.equal(saved.revision, 1);
  assert.equal(saved.subject, draft.subject);
  const audit = await Audit.find({ action: "registration.email_template.saved", targetId: "passenger" }).lean();
  assert.equal(audit.length, 1);
  assert.deepEqual(audit[0].details, { revision: 1 });
  assert.equal((await call(templates("driver"), "GET", undefined, as(admin))).body.data.revision, 0);
});

test("pausing registrations does not block login for existing fictitious accounts", async () => {
  const bcrypt = require("bcryptjs");
  for (const role of ["passenger", "driver"]) {
    assert.equal((await save(role, "paused")).status, 200);
    const credentials = fixture(role);
    await User.create({ ...credentials, password: await bcrypt.hash(credentials.password, 4), authStatus: "ACTIVE" });
    const login = await call("/api/v2/auth/login", "POST", { email: credentials.email, password: credentials.password });
    assert.equal(login.status, 200, JSON.stringify(login));
    assert.equal(login.body.user.role, role);
    assert.equal(typeof login.body.token, "string");
  }
});

const emailAction = (role, act) => path(role) + "/invite-email/" + act;
test("individual send requires review, rejects duplicate confirmation and uses the reviewed destination", async () => {
  const { mailTransporter } = require("../dist/config/mail");
  let calls = [];
  const original = mailTransporter.sendMail;
  mailTransporter.sendMail = async message => {
    calls.push(message);
    // Only the fake transport is reachable inside this test.
    await new Promise(resolve => setTimeout(resolve, 30));
    return { accepted: [message.to.address] };
  };
  try {
    process.env.TMJ_PASSENGER_GOOGLE_PLAY_URL = "https://play.google.com/store/apps/details?id=test.tmj.passenger";
    process.env.TMJ_PASSENGER_APP_STORE_URL = "https://apps.apple.com/br/app/test-passenger/id123456789";
    delete process.env.TMJ_INVITE_EMAIL_ENABLED;
    const [code] = await issue("passenger");
    const input = { code, name: "<Ana teste>", email: "ana@example.invalid" };
    const review = emailAction("passenger", "preview"), send = emailAction("passenger", "send");
    assert.equal((await call(send, "POST", input, as(admin))).body.code, "INVITE_EMAIL_DISABLED");
    assert.equal((await call(review, "POST", input, as(admin))).body.data.reviewToken, null);
    assert.equal(calls.length, 0);

    Object.assign(process.env, { TMJ_INVITE_EMAIL_ENABLED: "true", MAIL_HOST: "smtp.example.invalid", MAIL_USER: "fake", MAIL_PASS: "fake" });
    const pausedReview = await call(review, "POST", input, as(admin));
    assert.equal(pausedReview.body.data.canSend, false);
    assert.match(pausedReview.body.data.reason, /Somente por convite/);
    assert.equal((await save("passenger", "invite_only")).status, 200);
    assert.equal((await call(emailAction("driver", "preview"), "POST", input, as(admin))).status, 409);
    assert.equal((await call(review, "POST", input, as(formerAdmin, "admin"))).status, 403);
    assert.equal((await call(review, "POST", { ...input, email: "a@example.invalid,b@example.invalid" }, as(admin))).status, 400);
    const reviewed = (await call(review, "POST", input, as(admin))).body.data;
    assert.equal(reviewed.recipient.email, input.email);
    assert.equal(reviewed.parts.find(part => part.kind === "code").value, code);
    assert.equal(reviewed.stores.length, 2);
    assert.equal(calls.length, 0);
    const attempted = { ...input, reviewToken: reviewed.reviewToken };
    for (const bad of [{ ...input }, { ...attempted, name: "Outro" }, { ...attempted, email: "outro@example.invalid" }]) {
      assert.equal((await call(send, "POST", bad, as(admin))).body.code, "INVITE_EMAIL_REVIEW_REQUIRED");
    }
    const results = await Promise.all([call(send, "POST", attempted, as(admin)), call(send, "POST", attempted, as(admin))]);
    assert.deepEqual(results.map(res => res.status).sort(), [200, 409], JSON.stringify(results));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].to.address, input.email);
    assert.ok(calls[0].html.includes("&lt;Ana teste&gt;"));
    assert.ok(calls[0].text.includes(code));
    assert.equal(await Audit.countDocuments({ action: "registration.invite_email.accepted" }), 1);
    assert.equal((await call(send, "POST", attempted, as(admin))).status, 409);
    assert.equal(calls.length, 1);

    const [code2] = await issue("passenger");
    const second = { ...input, code: code2 };
    const preview2 = (await call(review, "POST", second, as(admin))).body.data;
    mailTransporter.sendMail = async () => { throw new Error("fictitious timeout"); };
    assert.equal((await call(send, "POST", { ...second, reviewToken: preview2.reviewToken }, as(admin))).body.code, "INVITE_EMAIL_UNCONFIRMED");
    assert.equal((await call(review, "POST", second, as(admin))).body.code, "INVITE_EMAIL_ALREADY_REQUESTED");
    assert.equal(await Invite.countDocuments({ emailStatus: "uncertain" }), 1);
  } finally {
    mailTransporter.sendMail = original;
    delete process.env.TMJ_INVITE_EMAIL_ENABLED;
  }
});
