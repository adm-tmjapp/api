const assert = require("node:assert/strict");
const { test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const bcrypt = require("bcryptjs");
const {
  createLoginGuard, loginOrigin, LoginThrottledError, normalizeLogin,
} = require("../dist/middlewares/loginGuard");

const origin = "192.0.2.1";
const limit = (fn, expected) => assert.throws(fn, error =>
  error instanceof LoginThrottledError && error.retryAfter === expected);

test("normaliza caixa/e-mail e mantém telefone legado; não aceita objetos", () => {
  assert.deepEqual(normalizeLogin({ email: " QA@EXAMPLE.INVALID ", password: "fixture" }),
    { identifier: "qa@example.invalid", password: "fixture" });
  assert.equal(normalizeLogin({ phone: 81900000000, password: "fixture" }).identifier,
    "81900000000");
  assert.equal(normalizeLogin({ email: {}, password: "fixture" }), null);
});

test("limita a combinação conta/origem sem bloquear o colega e libera após expirar", () => {
  let now = 0;
  const guard = createLoginGuard({ clock: () => now });
  for (let i = 0; i < 5; i++) guard.start("qa@example.invalid", origin).finish(false);
  limit(() => guard.start("qa@example.invalid", origin), 300);
  guard.start("colega@example.invalid", origin).finish(true);
  now = 300_000;
  guard.start("qa@example.invalid", origin).finish(true);
});

test("respeita o limite da mesma conta, inclusive quando muda do e-mail para o telefone", () => {
  const guard = createLoginGuard({ rules: { account: [2, 300_000] } });
  for (const alias of ["qa@example.invalid", "81900000000"]) {
    const attempt = guard.start(alias, origin);
    attempt.checkAccount("id-da-conta-ficticia");
    attempt.finish(false);
  }
  const attempt = guard.start("qa@example.invalid", "192.0.2.2");
  limit(() => attempt.checkAccount("id-da-conta-ficticia"), 300);
  attempt.finish(false);
});

test("limita origem, concorrência e memória sem retirar bloqueios antecipadamente", () => {
  const guard = createLoginGuard({ maxConcurrent: 1, rules: { origin: [2, 60_000] } });
  const first = guard.start("qa@example.invalid", origin);
  limit(() => guard.start("colega@example.invalid", origin), 1);
  first.finish(true);
  guard.start("teste@example.invalid", origin).finish(false);
  limit(() => guard.start("colega@example.invalid", origin), 60);
  guard.start("colega@example.invalid", "192.0.2.2").finish(true);

  let now = 0;
  const small = createLoginGuard({ maxBuckets: 3, clock: () => now });
  small.start("qa@example.invalid", origin).finish(false);
  limit(() => small.start("colega@example.invalid", origin), 15);
  now = 300_000;
  small.start("colega@example.invalid", origin).finish(false);
});

test("não confia em cabeçalho do cliente direto; usa o salto autorizado", () => {
  assert.equal(loginOrigin("::ffff:192.0.2.1", "192.0.2.9"), origin);
  assert.equal(loginOrigin("192.0.2.8", "192.0.2.9, 192.0.2.2", "192.0.2.8"),
    "192.0.2.2");
  assert.equal(loginOrigin("192.0.2.8", "192.0.2.9", "192.0.2.7"), "192.0.2.8");
});

test("proxy sem configuração conserva cotas por conta sem agrupar usuários", () => {
  const proxy = "192.0.2.8";
  const origin = loginOrigin(proxy, "192.0.2.9", "", true);
  assert.equal(origin, null);
  assert.equal(loginOrigin(proxy, "192.0.2.9", proxy, true), "192.0.2.9");
  assert.equal(loginOrigin(proxy, "texto-invalido", proxy, true), null);
  const guard = createLoginGuard({ rules: { origin: [1, 60_000], identifier: [2, 300_000] } });
  for (let i = 0; i < 2; i++) guard.start("qa@example.invalid", origin).finish(false);
  limit(() => guard.start("qa@example.invalid", origin), 300);
  guard.start("colega@example.invalid", origin).finish(true);
});

test("rotas v1 e v2 compartilham o limite, mantêm login legítimo e Retry-After", async t => {
  // O teste roda o controller, o serviço real de autenticação e bcrypt.
  // Apenas Mongo, inicialização Firebase e dados auxiliares de onboarding são substituídos.
  const firebaseModule = require.resolve("../dist/config/firebase");
  require.cache[firebaseModule] = {
    id: firebaseModule, filename: firebaseModule, loaded: true, exports: { default: {} },
  };
  t.after(() => delete require.cache[firebaseModule]);

  const AuthService = require("../dist/services/authService").default;
  const User = require("../dist/models/User").default;
  const password = "synthetic-test-password";
  const hash = await bcrypt.hash(password, 4);
  const users = new Map(["admin", "passenger", "driver"].map(role => [
    `${role}@example.invalid`,
    { _id: `qa-${role}`, role, password: hash, authStatus: "ACTIVE" },
  ]));
  const previousJwt = process.env.JWT_SECRET;
  const previousProxies = process.env.TMJ_LOGIN_TRUSTED_PROXY_IPS;
  const previousBehindProxy = process.env.TMJ_LOGIN_BEHIND_PROXY;
  const previousCloudRun = process.env.K_SERVICE;
  delete process.env.TMJ_LOGIN_BEHIND_PROXY;
  delete process.env.K_SERVICE;
  process.env.JWT_SECRET = "local-test-secret-not-used-outside-this-test";
  delete process.env.TMJ_LOGIN_TRUSTED_PROXY_IPS;
  t.after(() => {
    if (previousJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwt;
    if (previousProxies !== undefined) process.env.TMJ_LOGIN_TRUSTED_PROXY_IPS = previousProxies;
    if (previousBehindProxy !== undefined) process.env.TMJ_LOGIN_BEHIND_PROXY = previousBehindProxy;
    if (previousCloudRun !== undefined) process.env.K_SERVICE = previousCloudRun;
  });

  let lookups = 0;
  t.mock.method(User, "findOne", ({ $or }) => {
    lookups++;
    return users.get($or[0].email) ?? null;
  });
  t.mock.method(AuthService, "buildAuthResponse", async user => ({
    user: { id: user._id, role: user.role }, onboardingStatus: null,
  }));
  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../dist/routes/authRoutes").default);
  app.use("/api/v2/auth", require("../dist/v2/routes/authV2Routes").default);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const call = (prefix, credentials, data = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}${prefix}/login`, {
      method: "POST",
      headers: { "content-type": "application/json", ...data },
      body: JSON.stringify(credentials),
    });

  const target = "/api/auth";
  const mobile = "/api/v2/auth";
  const admin = await call(target, { email: "admin@example.invalid", password });
  assert.equal(admin.status, 200);
  const adminPayload = await admin.json();
  assert.equal(adminPayload.user.role, "admin");
  assert.equal(typeof adminPayload.token, "string");
  lookups = 0;

  for (let i = 0; i < 5; i++) {
    const result = await call(i < 3 ? target : mobile, {
      email: i < 3 ? " ADMIN@EXAMPLE.INVALID " : "admin@example.invalid",
      password: "errada",
    }, { "x-forwarded-for": `192.0.2.${i + 1}` });
    assert.equal(result.status, 401);
    assert.deepEqual(await result.json(), { success: false, message: "Credenciais inválidas" });
  }
  const blocked = await call(mobile, { identifier: "admin@example.invalid", password });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("Retry-After")) > 0);
  assert.deepEqual(await blocked.json(), {
    success: false, message: "Muitas tentativas de acesso. Aguarde e tente novamente.",
  });
  assert.equal(lookups, 5, "bloqueio ocorre antes da consulta e do bcrypt");

  const unknown = await call(target, { email: "inexistente@example.invalid", password: "errada" });
  assert.equal(unknown.status, 401);
  assert.deepEqual(await unknown.json(), { success: false, message: "Credenciais inválidas" });
  for (const role of ["passenger", "driver"]) {
    const login = await call(mobile, { identifier: `${role}@example.invalid`, password });
    assert.equal(login.status, 200);
    const data = await login.json();
    assert.equal(data.user.role, role);
    assert.equal(typeof data.token, "string");
  }
});
