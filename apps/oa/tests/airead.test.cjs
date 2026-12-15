const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * AI อ่านไฟล์แนบ OA — สิ่งที่ต้องไม่พัง:
 * 1) ส่งเฉพาะ PDF/รูป · ไฟล์ชนิดอื่นข้าม
 * 2) วงจร batch: pending → queued → done (ผลเข้า ai_final และขึ้นในเอกสาร) · error ลองใหม่ได้จำกัดครั้ง
 * 3) AI ปฏิเสธ/ผลอ่านไม่ได้ ไม่ทำให้ล้ม
 * ไม่เรียก API จริง — จำลองปลายทาง Anthropic ด้วย fetch ปลอม
 */
describe("AI อ่านไฟล์แนบ OA", () => {
  let ai, storage;
  const realFetch = global.fetch;
  const calls = [];
  let batchStatus = "in_progress";
  let results = [];

  before(async () => {
    process.env.ANTHROPIC_API_KEY = "test-key";
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      const json = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
      if (u.endsWith("/v1/messages/batches") && init.method === "POST") {
        calls.push(JSON.parse(init.body));
        return json({ id: "msgbatch_1", type: "message_batch", processing_status: "in_progress", request_counts: {}, results_url: null });
      }
      if (u.endsWith("/v1/messages/batches/msgbatch_1")) {
        return json({ id: "msgbatch_1", type: "message_batch", processing_status: batchStatus, request_counts: {}, results_url: "https://api.anthropic.com/v1/messages/batches/msgbatch_1/results" });
      }
      if (u.endsWith("/v1/messages/batches/msgbatch_1/results")) {
        return new Response(results.map((r) => JSON.stringify(r)).join("\n"), { headers: { "content-type": "application/binary" } });
      }
      throw new Error("unexpected fetch " + u);
    };
    ai = require("../.test-build/lib/oa-export/ai-read.js");
    storage = require("../.test-build/lib/storage.js");
    for (const t of ["oa_files", "feishu_records"]) await h.db.prepare(`DELETE FROM ${t}`).run();
    await h.db.prepare("DELETE FROM app_meta WHERE key = 'oa_ai_batch'").run();
    await h.db
      .prepare(`INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at) VALUES ('F1', 'oa-export', 'ขอซื้อ', 0, utc_now_text()) ON CONFLICT (table_id) DO NOTHING`)
      .run();
    const doc = { oa_key: "fs:I1", source: "feishu-direct", fields: { instance_code: "I1" }, attachments: { files: [] }, flags: {} };
    await h.db.prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES ('F1', 'fs:I1', ?::jsonb, 1, 'lark', utc_now_text())`).run(JSON.stringify(doc));
    await storage.putFile("oa-a.pdf", Buffer.from("%PDF-1.4 test"), "application/pdf");
    await storage.putFile("oa-b.png", Buffer.from("png"), "image/png");
    await storage.putFile("oa-c.xlsx", Buffer.from("xl"), "application/vnd.ms-excel");
    const add = (k, name, mime, st) =>
      h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, ai_status) VALUES ('I1', ?, ?, ?, ?, 'pending')`).run(k, name, mime, st);
    await add("a", "inv.pdf", "application/pdf", "oa-a.pdf");
    await add("b", "slip.png", "image/png", "oa-b.png");
    await add("c", "list.xlsx", "application/vnd.ms-excel", "oa-c.xlsx");
  });
  after(() => { global.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; });

  const files = () => h.db.prepare(`SELECT id::int id, name, ai_status, ai_final, ai_error FROM oa_files ORDER BY id`).all();

  test("สร้างคำขอ: PDF เป็น document · รูปเป็น image · ชนิดอื่นไม่ส่ง", () => {
    const p = ai.buildParams("application/pdf", "AAA");
    assert.equal(p.model, "claude-opus-5-5");
    assert.equal(p.messages[0].content[0].type, "document");
    assert.equal(p.output_config.format.type, "json_schema");
    assert.equal(ai.buildParams("image/png", "AAA").messages[0].content[0].type, "image");
    assert.equal(ai.buildParams("application/vnd.ms-excel", "AAA"), null);
  });

  test("แกะผล: JSON · ปฏิเสธ · อ่านไม่ได้", () => {
    assert.deepEqual(ai.parseResult({ stop_reason: "end_turn", content: [{ type: "text", text: '{"total": 10}' }] }), { ok: true, final: { total: 10 } });
    assert.equal(ai.parseResult({ stop_reason: "refusal", content: [] }).ok, false);
    assert.equal(ai.parseResult({ stop_reason: "end_turn", content: [{ type: "text", text: "nope" }] }).ok, false);
  });

  test("รอบแรก: ส่ง PDF + รูปเป็น batch เดียว · Excel ข้าม", async () => {
    const r = await ai.aiReadTick();
    assert.equal(r.submitted, 2);
    assert.equal(r.batch, "msgbatch_1");
    assert.deepEqual(calls[0].requests.map((x) => x.custom_id).length, 2);
    const f = await files();
    assert.deepEqual(f.map((x) => x.ai_status), ["queued", "queued", "skip"]);
  });

  test("batch ยังไม่เสร็จ → รอ ไม่ส่งซ้ำ", async () => {
    const r = await ai.aiReadTick();
    assert.equal(r.submitted, 0);
    assert.equal(calls.length, 1);
  });

  test("batch เสร็จ → เก็บผล อัปเดตเอกสาร · ใบที่ error ชั่วคราวกลับไปรอส่งใหม่", async () => {
    const f = await files();
    batchStatus = "ended";
    results = [
      { custom_id: `f${f[0].id}`, result: { type: "succeeded", message: { id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ doc_type: "invoice", total: 1250.5, low_confidence: ["tax"] }) }], usage: {} } } },
      { custom_id: `f${f[1].id}`, result: { type: "errored", error: { type: "error", error: { type: "overloaded_error", message: "busy" } } } },
    ];
    const r = await ai.aiReadTick();
    assert.equal(r.done, 1);
    assert.equal(r.failed, 1);
    const after = await files();
    assert.equal(after[0].ai_status, "done");
    assert.equal(after[0].ai_final.total, 1250.5);
    assert.equal(r.submitted, 1, "ใบที่ error ชั่วคราวถูกส่งใหม่ในรอบเดียวกัน");
    assert.equal(after[1].ai_status, "queued");

    const doc = await h.db.prepare(`SELECT fields FROM feishu_records WHERE record_id = 'fs:I1'`).get();
    const inv = doc.fields.attachments.files.find((x) => x.name === "inv.pdf");
    assert.equal(inv.ai.status, "done");
    assert.equal(inv.ai.final.total, 1250.5);
    assert.equal(doc.fields.flags.low_confidence_files, 1);
  });
});
