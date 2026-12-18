const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * AI (Gemini) อ่านไฟล์แนบ OA — สิ่งที่ต้องไม่พัง:
 * 1) ส่งเฉพาะ PDF/รูป · ไฟล์ชนิดอื่นข้าม
 * 2) อ่านได้ → ผลเข้า ai_final และขึ้นในเอกสาร · ปี พ.ศ. ถูกแปลง
 * 3) Gemini ไม่ว่าง (429/503) → หยุดรอบ ไม่นับเป็นครั้งที่พลาด · อ่านผลไม่ได้ → ลองใหม่จำกัดครั้ง
 * 4) key ผิด → แจ้งเตือนแอดมิน (โยน error)
 * ไม่เรียก API จริง — จำลอง Gemini ด้วย fetch ปลอม
 */
describe("AI (Gemini) อ่านไฟล์แนบ OA", () => {
  let ai, storage;
  const realFetch = global.fetch;
  const calls = [];
  let reply = () => ({ status: 200, body: {} });

  const ok = (obj) => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: "thinking...", thought: true }, { text: JSON.stringify(obj) }] }, finishReason: "STOP" }] } });

  before(async () => {
    process.env.GEMINI_API_KEY = "test-key";
    delete process.env.GEMINI_MODEL;
    process.env.OA_AI_READ_FULL = "true";
    global.fetch = async (url, init = {}) => {
      const u = String(url);
      if (!u.startsWith("https://generativelanguage.googleapis.com/v1beta/models/")) throw new Error("unexpected fetch " + u);
      calls.push({ url: u, key: init.headers["x-goog-api-key"], body: JSON.parse(init.body) });
      const r = reply(calls.at(-1));
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
    };
    ai = require("../.test-build/lib/oa-export/ai-read.js");
    storage = require("../.test-build/lib/storage.js");
    for (const t of ["oa_files", "feishu_records"]) await h.db.prepare(`DELETE FROM ${t}`).run();
    await h.db
      .prepare(`INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at) VALUES ('F1', 'oa-export', 'ขอซื้อ', 0, utc_now_text()) ON CONFLICT (table_id) DO NOTHING`)
      .run();
    const doc = { oa_key: "fs:I1", source: "feishu-direct", fields: { instance_code: "I1" }, attachments: { files: [] }, flags: {} };
    await h.db.prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES ('F1', 'fs:I1', ?::jsonb, 1, 'lark', utc_now_text())`).run(JSON.stringify(doc));
    await storage.putFile("oa-a.pdf", Buffer.from("%PDF-1.4 test"), "application/pdf");
    await storage.putFile("oa-b.png", Buffer.from("png"), "image/png");
    await storage.putFile("oa-c.xlsx", Buffer.from("xl"), "application/vnd.ms-excel");
  });
  after(() => { global.fetch = realFetch; delete process.env.GEMINI_API_KEY; });

  const add = (k, name, mime, st) =>
    h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, ai_status) VALUES ('I1', ?, ?, ?, ?, 'pending')`).run(k, name, mime, st);
  const files = () => h.db.prepare(`SELECT id::int id, name, ai_status, ai_final, ai_error, tries FROM oa_files ORDER BY id`).all();

  test("ตัวช่วย: ชนิดไฟล์ · schema ของ Gemini · ปี พ.ศ.", () => {
    assert.equal(ai.readableMime("application/pdf"), "application/pdf");
    assert.equal(ai.readableMime("image/jpg"), "image/jpeg");
    assert.equal(ai.readableMime("application/vnd.ms-excel"), null);
    const s = ai.geminiSchema(ai.SCHEMA);
    assert.equal(s.additionalProperties, undefined);
    assert.deepEqual(s.properties.total, { type: "number", nullable: true });
    assert.equal(s.properties.items.items.additionalProperties, undefined);
    assert.equal(ai.gregorian({ doc_date: "2569-10-05" }).doc_date, "2026-10-05");
    assert.equal(ai.gregorian({ doc_date: "2026-10-05" }).doc_date, "2026-10-05");
    // ปีไทยที่อ่านพลาด (เทียบ OA File Check 18 ธ.ค. 69)
    const NOW = Date.parse("2026-12-18T00:00:00Z");
    const fx = (d, low) => ai.fixDocDate({ doc_date: d, low_confidence: low }, NOW);
    assert.equal(fx("2069-11-30").doc_date, "2026-11-30", "พ.ศ. ย่อ 69 อ่านเป็น 2069");
    assert.equal(fx("2069-11-30").low_confidence, undefined, "แก้ได้ = ไม่ต้องติดธง");
    assert.equal(fx("2024-07-20").doc_date, "2024-07-20", "ปีจริงในช่วงปกติ ไม่แตะ");
    assert.equal(fx("2016-11-11").doc_date, "2016-11-11", "ไม่เดาปี");
    assert.deepEqual(fx("2016-11-11", ["seller"]).low_confidence, ["seller", "doc_date"], "ปีผิดปกติ → ติดธงให้คนตรวจ");
    assert.deepEqual(fx("2016-11-11", ["doc_date"]).low_confidence, ["doc_date"], "ไม่ติดธงซ้ำ");
    assert.equal(fx("2050-01-01").doc_date, "2050-01-01", "แปลงแล้วยังไม่สมเหตุผล → ไม่แปลง");
    assert.equal(ai.aiModel(), "gemini-3.1-flash-lite");
  });

  test("ผล AI ที่เก็บไว้ก่อนแก้: แก้ปีครั้งเดียว", async () => {
    const NOW = Date.parse("2026-12-18T00:00:00Z");
    await h.db.prepare("DELETE FROM oa_files").run();
    await h.db.prepare("DELETE FROM app_meta WHERE key = 'ai_doc_year_fix_v1'").run();
    const put = (k, d) => h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, ai_status, ai_final) VALUES ('Y1', ?, 'x.pdf', 'application/pdf', 'oa-a.pdf', 'done', ?::jsonb)`).run(k, JSON.stringify({ doc_date: d, total: 1 }));
    await put("a", "2069-10-30");
    await put("b", "2016-11-20");
    await put("c", "2026-11-01");
    assert.equal(await ai.fixStoredYearsOnce(NOW), 2);
    const got = await h.db.prepare(`SELECT src_key, ai_final FROM oa_files WHERE instance_code = 'Y1' ORDER BY src_key`).all();
    assert.equal(got[0].ai_final.doc_date, "2026-10-30");
    assert.deepEqual(got[1].ai_final.low_confidence, ["doc_date"]);
    assert.equal(got[2].ai_final.doc_date, "2026-11-01");
    await put("d", "2069-01-01");
    assert.equal(await ai.fixStoredYearsOnce(NOW), 0, "ทำครั้งเดียว");
    await h.db.prepare("DELETE FROM oa_files").run();
  });

  test("อ่าน PDF/รูป ได้ผล · ไฟล์ชนิดอื่นข้าม · ผลขึ้นในเอกสาร", async () => {
    await add("a", "inv.pdf", "application/pdf", "oa-a.pdf");
    await add("b", "slip.png", "image/png", "oa-b.png");
    await add("c", "list.xlsx", "application/vnd.ms-excel", "oa-c.xlsx");
    reply = () => ok({ doc_type: "Tax Invoice", doc_no: "IV-1", doc_date: "2569-12-05", seller: "ร้าน A", total: 107, tax: 7, subtotal: 100, items: [] });
    const r = await ai.aiReadTick();
    assert.deepEqual([r.read, r.done, r.failed, r.skipped], [2, 2, 0, 1]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].key, "test-key");
    assert.match(calls[0].url, /gemini-3\.1-flash-lite:generateContent$/);
    const parts = calls.flatMap((c) => c.body.contents[0].parts.map((p) => p.inline_data?.mime_type).filter(Boolean)).sort();
    assert.deepEqual(parts, ["application/pdf", "image/png"]);
    assert.equal(calls[0].body.generationConfig.responseMimeType, "application/json");
    const f = await files();
    assert.deepEqual(f.map((x) => x.ai_status), ["done", "done", "skip"]);
    assert.equal(f[0].ai_final.doc_date, "2026-12-05", "แปลง พ.ศ.");
    assert.equal(f[0].ai_final.seller, "ร้าน A");
  });

  test("Gemini ไม่ว่าง → หยุดรอบ ไม่นับครั้งที่พลาด", async () => {
    await add("d", "d.pdf", "application/pdf", "oa-a.pdf");
    const before = calls.length;
    reply = () => ({ status: 503, body: { error: { message: "overloaded" } } });
    const r = await ai.aiReadTick();
    assert.equal(r.busy, true);
    const d = (await files()).find((x) => x.name === "d.pdf");
    assert.equal(d.ai_status, "pending");
    assert.equal(d.tries, 0);
    assert.ok(calls.length - before <= 2);
  });

  test("ผลอ่านไม่ได้ → ลองใหม่ได้ 3 ครั้ง แล้วเป็น error", async () => {
    reply = () => ({ status: 200, body: { candidates: [{ content: { parts: [{ text: "not json" }] }, finishReason: "STOP" }] } });
    for (let i = 0; i < 3; i++) await ai.aiReadTick();
    const d = (await files()).find((x) => x.name === "d.pdf");
    assert.equal(d.ai_status, "error");
    assert.equal(d.tries, 3);
    assert.equal(d.ai_error, "อ่านผลจาก AI ไม่ได้");
  });

  test("Gemini ถูกบล็อก/ไม่มีคำตอบ → error ทันที ไม่วนซ้ำ", async () => {
    await add("e", "e.png", "image/png", "oa-b.png");
    reply = () => ({ status: 200, body: { promptFeedback: { blockReason: "SAFETY" } } });
    await ai.aiReadTick();
    const e = (await files()).find((x) => x.name === "e.png");
    assert.equal(e.ai_status, "error");
    assert.match(e.ai_error, /SAFETY/);
  });

  test("key ผิด → โยน error ให้แจ้งเตือนแอดมิน · ไฟล์ยังรออยู่", async () => {
    await add("g", "g.pdf", "application/pdf", "oa-a.pdf");
    reply = () => ({ status: 403, body: { error: { message: "API key not valid" } } });
    await assert.rejects(() => ai.aiReadTick(), /Gemini 403/);
    const g = (await files()).find((x) => x.name === "g.pdf");
    assert.equal(g.ai_status, "pending");
  });

  test("ปิดได้ด้วย OA_AI_READ=false · ไม่มี key = ปิด", () => {
    process.env.OA_AI_READ = "false";
    assert.equal(ai.aiReadEnabled(), false);
    delete process.env.OA_AI_READ;
    assert.equal(ai.aiReadEnabled(), true);
    const k = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    assert.equal(ai.aiReadEnabled(), false);
    process.env.GEMINI_API_KEY = k;
  });

  test("โหมดทดลอง (ค่าเริ่ม): อ่านรวมแค่ 5 ไฟล์แล้วหยุด", async () => {
    delete process.env.OA_AI_READ_FULL;
    await h.db.prepare("DELETE FROM oa_files").run();
    for (let i = 0; i < 8; i++) await add(`t${i}`, `t${i}.pdf`, "application/pdf", "oa-a.pdf");
    reply = () => ok({ doc_type: "Receipt", total: 1, items: [] });
    const before = calls.length;
    const r1 = await ai.aiReadTick();
    assert.equal(r1.read, 5);
    assert.equal(r1.trialLeft, 5);
    const r2 = await ai.aiReadTick();
    assert.equal(r2.read, 0, "ครบโควตาแล้ว ไม่อ่านต่อ");
    assert.equal(r2.trialLeft, 0);
    assert.equal(calls.length - before, 5);
    process.env.OA_AI_READ_FULL = "true";
    const r3 = await ai.aiReadTick();
    assert.equal(r3.read, 3, "เปิดเต็มแล้วอ่านที่เหลือ");
  });

  test("หน้าตรวจผล AI: ไฟล์ที่อ่านแล้ว พร้อมเลขที่ OA และยอดในฟอร์ม", async () => {
    const c = require("../.test-build/lib/oa-export/ai-check.js");
    await h.db.prepare("DELETE FROM oa_files").run();
    await h.db.prepare("UPDATE feishu_records SET fields = fields || ?::jsonb WHERE record_id = 'fs:I1'")
      .run(JSON.stringify({ serial: "S-1", form_name: "ขอซื้อ", approval: { instance_code: "I1" } }));
    await h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, ai_status, ai_final) VALUES ('I1', 'x', 'inv.pdf', 'application/pdf', 'oa-a.pdf', 'done', ?::jsonb)`)
      .run(JSON.stringify({ total: 107, seller: "ร้าน A" }));
    await h.db.prepare(`INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, ai_status) VALUES ('I1', 'y', 'w.pdf', 'application/pdf', 'oa-a.pdf', 'pending')`).run();
    const rows = await c.aiCheckRows(10);
    assert.equal(rows.length, 1, "เฉพาะที่อ่านแล้ว");
    assert.equal(rows[0].serial, "S-1");
    assert.equal(rows[0].ai.seller, "ร้าน A");
    const counts = await c.aiCheckCounts();
    assert.deepEqual([counts.done, counts.pending], [1, 1]);
  });

  test("ไฟล์ซ้ำ (sha256 เดียวกัน) อ่านครั้งเดียว ที่เหลือใช้ผลเดิม", async () => {
    process.env.OA_AI_READ_FULL = "true";
    await h.db.prepare("DELETE FROM oa_files").run();
    const ins = (k, sha, st = "pending", fin = null) => h.db.prepare(
      `INSERT INTO oa_files (instance_code, src_key, name, mime, storage_name, sha256, ai_status, ai_final) VALUES ('I1', ?, ?, 'application/pdf', 'oa-a.pdf', ?, ?, ?::jsonb)`,
    ).run(k, k + ".pdf", sha, st, fin);
    await ins("old", "AAA", "done", JSON.stringify({ total: 9, seller: "เดิม" }));
    await ins("dupOld", "AAA");        // ซ้ำกับที่อ่านแล้ว → ใช้ผลเดิม ไม่เรียก AI
    await ins("n1", "BBB");
    await ins("n2", "BBB");            // ซ้ำกันในรอบเดียวกัน → อ่านครั้งเดียว
    await ins("n3", "CCC");
    reply = () => ok({ doc_type: "Receipt", total: 5, items: [] });
    const before = calls.length;
    const r1 = await ai.aiReadTick();
    assert.equal(calls.length - before, 2, "อ่าน BBB กับ CCC อย่างละครั้ง");
    assert.equal(r1.reused, 1);
    const r2 = await ai.aiReadTick();
    assert.equal(calls.length - before, 2, "รอบสองไม่เรียก AI เพิ่ม");
    const f = await h.db.prepare("SELECT src_key, ai_status, ai_final FROM oa_files ORDER BY id").all();
    assert.ok(f.every((x) => x.ai_status === "done"), JSON.stringify(f.map((x) => x.ai_status)));
    assert.equal(f.find((x) => x.src_key === "dupOld").ai_final.seller, "เดิม");
    assert.equal(f.find((x) => x.src_key === "n2").ai_final.total, 5);
    assert.ok(r2.reused >= 1);
  });
});
