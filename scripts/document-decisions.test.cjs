const assert = require("node:assert/strict");
const {test}=require("node:test");
const Documents=require("../dist/models/DriverDocument").default;
const {documentDecision,listDriverDocumentDecisions}=require("../dist/v2/services/driverDocumentDecisionService");
const date=new Date("2026-12-04T20:00:00Z");

test("decisão no sino consulta somente documentos revisados da conta e exclui anexos e motivo privado",async t=>{
  t.mock.method(Documents,"find",filter=>{
    assert.deepEqual(filter,{user:"driver-fixture",status:{$in:["APPROVED","REJECTED"]},reviewedAt:{$type:"date"}});
    return {select(fields) {
      assert.equal(fields,"_id type status reviewedAt");
      return {sort(sort) {
        assert.deepEqual(sort,{reviewedAt:-1,_id:-1});
        return {limit(limit) {
          assert.equal(limit,30);
          return {lean:async()=>[
            {_id:"doc-a",type:"CRIMINAL_RECORD",status:"REJECTED",reviewedAt:date,rejectionReason:"não publicar",fileUrl:"não publicar"},
            {_id:"doc-pending",type:"CNH",status:"PENDING",reviewedAt:date},
          ]};
        }};
      }};
    }};
  });
  const rows=await listDriverDocumentDecisions("driver-fixture");
  assert.deepEqual(rows,[documentDecision({documentId:"doc-a",documentType:"CRIMINAL_RECORD",status:"REJECTED",reviewedAt:date})]);
  assert.ok(!JSON.stringify(rows).includes("não publicar"));
  assert.equal(rows[0].id,"doc-a:REJECTED:2026-12-04T20:00:00.000Z");
  assert.match(rows[0].body,/certidão de antecedentes/);
});
