const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");
const test = require("node:test");
const express = require("express");
const jwt = require("jsonwebtoken");
const { Types } = require("mongoose");
const authMiddleware = require("../dist/middlewares/authMiddleware").default;
const User = require("../dist/models/User").default;
const { LegalDocumentHead, LegalDocumentVersion } = require("../dist/models/LegalDocument");
const { publicLegalDocumentRoutes, adminLegalDocumentRoutes } = require("../dist/v2/routes/legalDocumentRoutes");

function wireSyntheticPersistence(t) {
  const heads = new Map();
  const versions = new Map();
  let nextId = 1;
  const query = (value) => ({
    select() { return this; },
    async lean() { return structuredClone(value ?? null); },
  });
  const state = { active: true, ambiguousWrite: false, versions };
  t.mock.method(User, "exists", async (criteria) => {
    assert.equal(criteria.role, "admin");
    assert.equal(criteria.authStatus, "ACTIVE");
    return state.active ? { _id: criteria._id } : null;
  });
  t.mock.method(LegalDocumentHead, "findById", (key) => query(heads.get(key)));
  t.mock.method(LegalDocumentHead, "create", async (record) => {
    if (heads.has(record._id)) throw Object.assign(new Error("duplicate"), { code: 11000 });
    heads.set(record._id, structuredClone({ published: null, history: [], ...record }));
  });
  t.mock.method(LegalDocumentHead, "updateOne", async (criteria, update) => {
    const head = heads.get(criteria._id);
    if (head.revision !== criteria.revision || (head.draft?.revision ?? null) !== criteria["draft.revision"]) {
      return { matchedCount: 0 };
    }
    Object.assign(head, structuredClone(update.$set));
    if (update.$push) head.history.push(structuredClone(update.$push.history));
    if (update.$inc) head.revision += update.$inc.revision;
    if (state.ambiguousWrite) {
      state.ambiguousWrite = false;
      throw new Error("mock lost acknowledgement");
    }
    return { matchedCount: 1 };
  });
  t.mock.method(LegalDocumentVersion, "findOne", (criteria) => {
    const body = versions.get(criteria._id);
    return query(body?.docKey === criteria.docKey ? body : null);
  });
  t.mock.method(LegalDocumentVersion, "create", async (body) => {
    const _id = String(nextId++);
    versions.set(_id, structuredClone(body));
    return { _id };
  });
  t.mock.method(LegalDocumentVersion, "deleteOne", async (criteria) => {
    assert.equal(versions.get(criteria._id)?.docKey, criteria.docKey);
    versions.delete(criteria._id);
  });
  return state;
}

test("Legal document routes preserve published versions, audience boundaries, and editor permissions", async (t) => {
  const state = wireSyntheticPersistence(t);
  const originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  t.after(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });
  const app = express();
  app.use(express.json());
  app.use("/api/v2/legal-documents", publicLegalDocumentRoutes);
  app.use("/api/v2/admin/legal-documents", authMiddleware("admin"), adminLegalDocumentRoutes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/v2`;
  const editor = "507f1f77bcf86cd799439011";
  const adminToken = jwt.sign({ id: editor, role: "admin" }, process.env.JWT_SECRET);
  const driverToken = jwt.sign({ id: editor, role: "driver" }, process.env.JWT_SECRET);
  async function request(path, { method = "GET", token, body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: response.headers.get("content-type")?.startsWith("application/json") ? await response.json() : await response.text() };
  }
  const publicPath = "/legal-documents/passenger/terms";
  const authorizedPath = "/admin" + publicPath;
  const put = (blocks, expectedRevision) => request(authorizedPath + "/draft", {
    method: "PUT", token: adminToken, body: { blocks, expectedRevision },
  });
  const publish = (expectedRevision) => request(authorizedPath + "/publish", {
    method: "POST", token: adminToken, body: { expectedRevision },
  });

  assert.deepEqual(await request(publicPath), { status: 200, body: { document: null } });
  assert.equal((await request(authorizedPath)).status, 401);
  assert.equal((await request(authorizedPath, { token: driverToken })).status, 403);
  state.active = false;
  assert.equal((await request(authorizedPath, { token: adminToken })).status, 403);
  state.active = true;
  assert.equal((await request("/legal-documents/other/terms")).status, 404);
  assert.equal((await request("/legal-documents/driver/privacy")).status, 404);
  assert.equal((await put([{ kind: "p", runs: [{ text: "Portal", href: "http://example.test" }] }], 0)).status, 400);
  assert.equal((await put([{ kind: "p", runs: [{ text: "Portal", href: "https://test@example.test" }] }], 0)).status, 400);
  assert.equal((await put([{ kind: "p", runs: [{ text: "Extra", size: 49 }] }], 0)).status, 400);
  assert.equal((await put([{ kind: "p", runs: [{ text: "é".repeat(43000) }] }], 0)).status, 413);

  const emptyDraft = await put([{ kind: "p", runs: [{ text: " \u200b" }] }], 0);
  assert.equal((await publish(emptyDraft.body.draft.revision)).status, 400);
  const formatted = [{ kind: "h1", align: "center", runs: [
    { text: "Termos", bold: true, italic: true, underline: true, font: "serif", size: 22, href: "https://example.test/" },
  ] }];
  const draft = await put(formatted, emptyDraft.body.draft.revision);
  assert.equal(draft.status, 200);
  assert.deepEqual(draft.body.draft.blocks, formatted);
  assert.equal((await put(formatted, emptyDraft.body.draft.revision)).status, 409);
  assert.deepEqual(await request(publicPath), { status: 200, body: { document: null } });

  const results = await Promise.all([publish(draft.body.draft.revision), publish(draft.body.draft.revision)]);
  assert.deepEqual(results.map((value) => value.status).sort(), [200, 409]);
  assert.equal(state.versions.size, 1);
  const publicFirst = await request(publicPath);
  assert.equal(publicFirst.body.document.version, 1);
  assert.deepEqual(publicFirst.body.document.blocks, formatted);
  assert.equal(Object.hasOwn(publicFirst.body.document, "publishedBy"), false);
  assert.deepEqual((await request("/legal-documents/driver/terms")).body, { document: null });
  assert.deepEqual((await request("/legal-documents/passenger/usage-policy")).body, { document: null });
  assert.deepEqual((await request("/legal-documents/driver/usage-policy")).body, { document: null });

  const secondBlocks = [{ kind: "ul", runs: [{ text: "Novo item", font: "mono" }] }];
  const second = await put(secondBlocks, 0);
  assert.ok(second.body.draft.revision > draft.body.draft.revision);
  assert.equal((await request(publicPath)).body.document.version, 1);
  assert.equal((await request(authorizedPath, { method: "DELETE", token: adminToken })).status, 404);
  assert.equal((await publish(second.body.draft.revision)).status, 200);
  const editable = (await request(authorizedPath, { token: adminToken })).body;
  assert.equal(editable.draft, null);
  assert.equal(editable.published.publishedBy, editor);
  assert.deepEqual(editable.history.map((entry) => entry.version), [2, 1]);
  assert.equal(Object.hasOwn(editable.history[1], "blocks"), false);
  assert.deepEqual((await request(authorizedPath + "/versions/1", { token: adminToken })).body.document.blocks, formatted);
  assert.equal((await request(publicPath + "/versions/1")).status, 404);

  const third = await put(formatted, 0);
  state.ambiguousWrite = true;
  assert.equal((await publish(third.body.draft.revision)).status, 503);
  assert.equal((await request(publicPath)).body.document.version, 3);
  assert.equal((await publish(third.body.draft.revision)).status, 409);
  const shared = "/legal-documents/all/privacy-policy";
  const sharedAdmin = "/admin" + shared;
  assert.equal((await request("/legal-documents/driver/privacy-policy")).status, 404);
  assert.equal((await request("/legal-documents/passenger/privacy-policy")).status, 404);
  assert.equal((await request("/legal-documents/all/terms")).status, 404);
  assert.equal((await request(sharedAdmin, { token: driverToken })).status, 403);
  const privacyBlocks = [{ kind: "h1", runs: [{ text: "Política fictícia dos apps" }] }];
  const globalDraft = await request(sharedAdmin + "/draft", {
    method: "PUT", token: adminToken, body: { blocks: privacyBlocks, expectedRevision: 0 },
  });
  assert.equal(globalDraft.status, 200);
  assert.deepEqual((await request(sharedAdmin, { token: adminToken })).body.draft.blocks, privacyBlocks);
  assert.deepEqual(await request(shared), { status: 200, body: { document: null } });
  assert.equal((await request(publicPath)).body.document.version, 3);
  assert.equal((await request(sharedAdmin + "/publish", {
    method: "POST", token: adminToken, body: { expectedRevision: globalDraft.body.draft.revision },
  })).status, 200);
  assert.deepEqual((await request(shared)).body.document.blocks, privacyBlocks);

});


test("Mongoose records preserve reference IDs and long structured content", () => {
  const date = new Date();
  const id = new Types.ObjectId();
  const ref = { _id: id, version: 1, publishedAt: date, publishedBy: "test-admin" };
  const blocks = [{ kind: "p", align: "justify", runs: [{ text: "Seção ".repeat(8500), bold: true }] }];
  const actual = new LegalDocumentHead({
    _id: "passenger:terms",
    revision: 3,
    draft: { blocks, revision: 3, updatedAt: date },
    published: ref,
    history: [ref],
  });
  assert.equal(actual.validateSync(), undefined);
  const data = actual.toObject();
  assert.equal(data.published._id.toString(), id.toString());
  assert.equal(data.history[0]._id.toString(), id.toString());
  assert.deepEqual(data.draft.blocks, blocks);
  const archived = new LegalDocumentVersion({ _id: id, docKey: "passenger:terms", blocks });
  assert.equal(archived.validateSync(), undefined);
  assert.deepEqual(archived.toObject().blocks, blocks);
});
