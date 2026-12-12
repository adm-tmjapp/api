const { test } = require("node:test");
const assert = require("node:assert/strict");
const DriverDocument = require("../dist/models/DriverDocument").default;
const storage = require("../dist/services/driverDocumentService").default;
const { resubmitDriverDocument } = require("../dist/v2/services/driverDocumentResubmissionService");

const user = "111111111111111111111111";
const id = "222222222222222222222222";
const approvedId = "333333333333333333333333";
const changedAt = new Date("2026-12-12T20:00:00Z");
const photo = {
  buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  size: 4,
  originalname: "comprovante.jpg",
};

function mockSlot(t, current) {
  return t.mock.method(DriverDocument, "findOne", (slot) => {
    assert.deepEqual(slot, { user, type: "CNH", side: "FRONT" });
    return {
      sort(fields) {
        assert.deepEqual(fields, { updatedAt: -1, createdAt: -1, _id: -1 });
        return { select: () => ({ lean: async () => current() }) };
      },
    };
  });
}

test("substitui só a frente devolvida da CNH e restaura o estado de análise", async (t) => {
  mockSlot(t, () => ({ _id: id, status: "REJECTED", updatedAt: changedAt }));
  const discard = t.mock.fn();
  const upload = t.mock.method(storage, "stageFile", async (file, actor) => {
    assert.equal(actor, user);
    assert.equal(file.mimetype, "image/jpeg");
    return { fileUrl: "https://example.test/fixture-document", discard };
  });
  const writes = t.mock.method(DriverDocument, "updateOne", async (filter, update) => {
    assert.deepEqual(filter, {
      user, _id: id, type: "CNH", side: "FRONT", status: "REJECTED", updatedAt: changedAt,
    });
    assert.deepEqual(update, {
      $set: { status: "PENDING", fileUrl: "https://example.test/fixture-document", filename: "comprovante.jpg" },
      $unset: { rejectionReason: "", reviewedAt: "" },
    });
    return { matchedCount: 1 };
  });
  assert.equal(await resubmitDriverDocument(user, id, "cnhFront", photo), undefined);
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(discard.mock.callCount(), 0);
});

test("não envia arquivos se o documento rejeitado não for o registro atual daquela sessão", async (t) => {
  mockSlot(t, () => ({ _id: approvedId, status: "APPROVED", updatedAt: changedAt }));
  const upload = t.mock.method(storage, "stageFile", async () => { throw new Error("non-test upload"); });
  await assert.rejects(resubmitDriverDocument(user, id, "cnhFront", photo), { status: 409 });
  assert.equal(upload.mock.callCount(), 0);
});

test("descarta somente novo arquivo se a aprovação vencer uma disputa durante o reenvio", async (t) => {
  mockSlot(t, () => ({ _id: id, status: "REJECTED", updatedAt: changedAt }));
  const discard = t.mock.fn(async () => {});
  t.mock.method(storage, "stageFile", async () => ({ fileUrl: "https://example.test/new", discard }));
  t.mock.method(DriverDocument, "updateOne", async () => ({ matchedCount: 0 }));
  await assert.rejects(resubmitDriverDocument(user, id, "cnhFront", photo), { status: 409 });
  assert.equal(discard.mock.callCount(), 1);
});

test("mantém arquivo novo se não for possível confirmar o resultado da gravação", async (t) => {
  mockSlot(t, () => ({ _id: id, status: "REJECTED", updatedAt: changedAt }));
  const discard = t.mock.fn(async () => {});
  t.mock.method(storage, "stageFile", async () => ({ fileUrl: "https://example.test/new", discard }));
  t.mock.method(DriverDocument, "updateOne", async () => { throw new Error("resultado incerto"); });
  await assert.rejects(resubmitDriverDocument(user, id, "cnhFront", photo), /resultado incerto/);
  assert.equal(discard.mock.callCount(), 0);
});

test("PDF de documento não é formato válido para prova de vida", async () => {
  const pdf = { buffer: Buffer.from("%PDF-"), size: 5, originalname: "selfie.pdf" };
  await assert.rejects(resubmitDriverDocument(user, id, "selfie", pdf), { status: 422 });
});

test("a rota recebe multipart e usa o motorista autenticado sem ecoar o documento", async (t) => {
  const env = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "fixture-tmj-upd515";
  t.after(() => {
    if (env === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = env;
  });
  const firebasePath = require.resolve("../dist/config/firebase");
  require.cache[firebasePath] = { exports: {
    messaging() { throw new Error("Notificações externas não são usadas no teste"); },
  } };
  const express = require("express");
  const jwt = require("jsonwebtoken");
  const app = express();
  app.use(require("../dist/v2/routes/driverV2Routes").default);
  mockSlot(t, () => ({ _id: id, status: "REJECTED", updatedAt: changedAt }));
  const store = t.mock.method(storage, "stageFile", async (_file, caller) => {
    assert.equal(caller, user);
    return { fileUrl: "https://example.test/private-fixture", discard: async () => {} };
  });
  t.mock.method(DriverDocument, "updateOne", async () => ({ matchedCount: 1 }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/profile/documents/resubmission`;
  const send = (role) => {
    const form = new FormData();
    form.set("documentId", id);
    form.set("item", "cnhFront");
    form.set("file", new Blob([photo.buffer], { type: "image/jpeg" }), "fixture.jpg");
    return fetch(url, {
      method: "POST",
      headers: role ? { Authorization: "Bearer " + jwt.sign({ id: user, role }, process.env.JWT_SECRET) } : {},
      body: form,
    });
  };
  assert.equal((await send()).status, 401);
  assert.equal((await send("passenger")).status, 403);
  assert.equal((await send("admin")).status, 403);
  assert.equal(store.mock.callCount(), 0);
  const success = await send("driver");
  assert.equal(success.status, 200);
  assert.deepEqual(await success.json(), { success: true });
  assert.equal(store.mock.callCount(), 1);
});
