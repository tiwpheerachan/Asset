const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ไฟล์แนบของเอกสารเดิมจาก OA File Check — ย้ายไปเปิดตรงจาก R2 และใช้ผล AI เดิม
 * สิ่งที่ต้องไม่พัง: ไฟล์ใหม่ที่ OA File Check เคยอ่านแล้วไม่ส่ง AI อ่านซ้ำ · อ่านถังเดิมได้เฉพาะโฟลเดอร์ไฟล์แนบ
 */
describe("ไฟล์แนบเอกสารเดิม (OA File Check)", () => {
  let ai, storage;
  before(async () => {
    ai = require("../.test-build/lib/oa-export/ai-read.js");
    storage = require("../.test-build/lib/storage.js");
    await h.db.prepare("DELETE FROM oa_files").run();
    await h.db.prepare("DELETE FROM oa_legacy_ai").run();
  });

  test("ไฟล์ที่ OA File Check อ่านแล้ว (sha256 ตรง) → ใช้ผลเดิม ไม่ส่ง AI", async () => {
    await h.db.prepare(`INSERT INTO oa_legacy_ai (sha256, final, model) VALUES ('s-old', ?::jsonb, 'gemini-3.8-flash')`).run(JSON.stringify({ total: 1234.5, doc_no: "INV-1" }));
    await h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, sha256, ai_status) VALUES ('L1', 'a', 'inv.pdf', 'application/pdf', 'oa-x.pdf', 's-old', 'pending')`).run();
    await h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, sha256, ai_status) VALUES ('L1', 'b', 'new.pdf', 'application/pdf', 'oa-y.pdf', 's-new', 'pending')`).run();
    const codes = await ai.reuseDone();
    assert.deepEqual(codes, ["L1"]);
    const rows = await h.db.prepare(`SELECT src_key, ai_status, ai_final FROM oa_files WHERE instance_code = 'L1' ORDER BY src_key`).all();
    assert.equal(rows[0].ai_status, "done");
    assert.equal(rows[0].ai_final.total, 1234.5);
    assert.equal(rows[1].ai_status, "pending", "ไฟล์ที่ไม่เคยอ่าน ยังรอ AI");
  });

  test("ถังเดิม: ปิดอยู่ถ้าไม่ตั้ง LEGACY_S3_BUCKET · อ่านได้เฉพาะ backups/files/", async () => {
    delete process.env.LEGACY_S3_BUCKET;
    assert.equal(storage.legacyStorageEnabled(), false);
    assert.equal(await storage.getLegacyFile("backups/files/a/b.pdf"), null);
    process.env.LEGACY_S3_BUCKET = "oa-files";
    // ในเทสต์ไม่ได้ตั้ง S3_BUCKET → ยังปิด (ใช้ client เดียวกับที่เก็บหลัก)
    assert.equal(storage.legacyStorageEnabled(), storage.usingS3);
    assert.equal(await storage.getLegacyFile("uploads/secret.pdf"), null);
    assert.equal(await storage.getLegacyFile("backups/files/../db.sqlite"), null);
    delete process.env.LEGACY_S3_BUCKET;
  });
});
