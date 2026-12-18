const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ดาวน์โหลดไฟล์แนบ OA — ลิงก์ของ Feishu อายุสั้น
 * 17 ธ.ค. 69: โหลดไม่ได้เลยทุกรอบ เพราะใช้ลิงก์ที่จดไว้ตอนอ่านใบ (หมดอายุแล้ว) และหยิบไฟล์เก่าสุดก่อน
 * สิ่งที่ต้องไม่พัง: ขอลิงก์สดจากใบก่อนโหลด · ไฟล์ใหม่ก่อน · ลิงก์เสีย/ใบหาย นับว่าล้มอย่างมีเหตุผล
 */

describe("ดาวน์โหลดไฟล์แนบด้วยลิงก์สดจาก Feishu", () => {
  let d;
  const realFetch = global.fetch;
  let instances;     // instance_code → ไฟล์ในใบตอนนี้ (ลิงก์สด)
  let fileCalls;     // ลิงก์ที่ถูกโหลดจริง
  let instanceCalls;

  before(async () => {
    process.env.FEISHU_BASE_APP_ID = "test-app";
    process.env.FEISHU_BASE_APP_SECRET = "test-secret";
    process.env.FEISHU_BASE_DOMAIN = "https://feishu.test";
    global.fetch = async (url) => {
      const u = String(url);
      const json = (data, status = 200) => new Response(JSON.stringify({ code: 0, msg: "ok", ...data }), { status, headers: { "content-type": "application/json" } });
      if (u.includes("/auth/v3/tenant_access_token")) return json({ tenant_access_token: "t", expire: 7200 });
      const m = u.match(/\/approval\/v4\/instances\/([^?]+)/);
      if (m) {
        const code = decodeURIComponent(m[1]);
        instanceCalls.push(code);
        if (!instances[code]) return new Response(JSON.stringify({ code: 1395001, msg: "instance not found" }), { headers: { "content-type": "application/json" } });
        return json({ data: { instance_code: code, status: "APPROVED", form: JSON.stringify([{ id: "w3", name: "附件", type: "attachmentV2", value: instances[code], ext: "inv.pdf" }]) } });
      }
      if (u.startsWith("https://files.test/")) {
        fileCalls.push(u);
        if (u.includes("stale")) return json({ code: 99991663, msg: "url expired" }, 200);
        if (u.includes("gone")) return new Response("no", { status: 404 });
        return new Response(Buffer.from("%PDF-1.4 " + u), { headers: { "content-type": "application/pdf" } });
      }
      throw new Error("unexpected fetch " + u);
    };
    d = require("../.test-build/lib/oa-export/feishu-direct.js");
  });
  after(() => { global.fetch = realFetch; });

  beforeEach(async () => {
    instances = {};
    fileCalls = [];
    instanceCalls = [];
    await h.db.prepare("DELETE FROM oa_files").run();
    await h.db.prepare("DELETE FROM app_meta WHERE key = 'oa_files_tries_reset_v1'").run();
  });

  const addFile = (code, i, url, tries = 0) =>
    h.db
      .prepare(`INSERT INTO oa_files (instance_code, src_key, source, field, name, url, tries) VALUES (?, ?, 'form', '附件', 'inv.pdf', ?, ?)`)
      .run(code, `form:w3:${i}`, url, tries);
  const file = (code, i) => h.db.prepare(`SELECT storage_name, url, tries, error, ai_status FROM oa_files WHERE instance_code = ? AND src_key = ?`).get(code, `form:w3:${i}`);

  test("ลิงก์เก่าหมดอายุ → ขอลิงก์สดจากใบแล้วโหลดสำเร็จ", async () => {
    await addFile("I1", 0, "https://files.test/stale-1");
    instances.I1 = ["https://files.test/fresh-1"];
    const r = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r.ok, 1);
    assert.equal(r.failed, 0);
    assert.deepEqual(fileCalls, ["https://files.test/fresh-1"], "ไม่ใช้ลิงก์เก่า");
    const f = await file("I1", 0);
    assert.ok(f.storage_name?.startsWith("oa-"));
    assert.equal(f.url, "https://files.test/fresh-1");
    assert.equal(f.ai_status, "pending");
  });

  test("อ่านใบครั้งเดียวต่อใบ แม้มีหลายไฟล์", async () => {
    await addFile("I2", 0, "x");
    await addFile("I2", 1, "x");
    instances.I2 = ["https://files.test/a", "https://files.test/b"];
    const r = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r.ok, 2);
    assert.deepEqual(instanceCalls, ["I2"]);
  });

  test("ไฟล์ใหม่ได้โหลดก่อน เมื่อเกินโควตาต่อรอบ", async () => {
    await addFile("OLD", 0, "x");
    await addFile("NEW", 0, "x");
    instances.OLD = ["https://files.test/old"];
    instances.NEW = ["https://files.test/new"];
    const r = await d.downloadPendingFiles(1, Date.now() + 60_000);
    assert.equal(r.ok, 1);
    assert.deepEqual(fileCalls, ["https://files.test/new"]);
  });

  test("Feishu ตอบเป็น JSON แทนไฟล์ → นับว่าล้ม ไม่เก็บเป็นไฟล์ และบอกสาเหตุ", async () => {
    await addFile("I3", 0, "x");
    instances.I3 = ["https://files.test/stale-again"];
    const r = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r.ok, 0);
    assert.equal(r.failed, 1);
    assert.match(r.firstError, /url expired/);
    const f = await file("I3", 0);
    assert.equal(f.storage_name, null);
    assert.equal(f.tries, 1);
  });

  test("ไฟล์ถูกลบออกจากใบแล้ว → เลิกลองทันที", async () => {
    await addFile("I4", 0, "x");
    await addFile("I4", 1, "x");
    instances.I4 = ["https://files.test/only-first"];
    const r = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r.ok, 1);
    assert.equal(r.failed, 1);
    const f = await file("I4", 1);
    assert.equal(f.tries, 5);
    assert.match(f.error, /ไม่พบไฟล์/);
  });

  test("อ่านใบไม่ได้ → ไฟล์ของใบนั้นนับว่าล้ม ใบอื่นยังโหลดต่อ", async () => {
    await addFile("MISSING", 0, "x");
    await addFile("OK", 0, "x");
    instances.OK = ["https://files.test/ok"];
    const r = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r.ok, 1);
    assert.equal(r.failed, 1);
    assert.match((await file("MISSING", 0)).error, /อ่านใบจาก Feishu ไม่ได้/);
  });

  test("ไฟล์ที่เคยล้มครบ 5 ครั้งก่อนแก้ ได้ลองใหม่อีกรอบ (ครั้งเดียว)", async () => {
    await addFile("I5", 0, "https://files.test/stale-old", 5);
    instances.I5 = ["https://files.test/fresh-5"];
    const r = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r.ok, 1);

    // รอบถัดไปไม่รีเซ็ตซ้ำ
    await addFile("I6", 0, "x", 5);
    instances.I6 = ["https://files.test/fresh-6"];
    const r2 = await d.downloadPendingFiles(20, Date.now() + 60_000);
    assert.equal(r2.ok, 0);
    assert.equal((await file("I6", 0)).tries, 5);
  });
});
