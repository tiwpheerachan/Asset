const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ดึงตรงจาก Feishu กับข้อมูลจริงของบริษัท (เหตุ 15 ธ.ค. 69: ฐานข้อมูลค้าง 20 นาที)
 * 1) ฟอร์มที่ OA File Check โหลดจาก Excel มี table_id "upload:<ชื่อ>" → ต้องจับคู่กับ approval code ด้วยชื่อฟอร์ม
 *    ไม่ใช่มองเป็นฟอร์มใหม่แล้วดึงย้อนหลังทั้งหมด
 * 2) เอกสารเดิมไม่มี instance code ในช่องฟอร์ม → จับคู่ด้วย "<ฟอร์ม>:<申请编号>" หรือ approval.instance_code ห้ามเกิดแถวซ้ำ
 * 3) หนึ่งรอบอ่านไม่เกินโควตา และไม่ดึงย้อนหลังถ้าไม่ได้เปิด FEISHU_BACKFILL
 */

const T0 = Date.parse("2026-12-14T03:00:00Z");
const mk = (code, serial, status = "PENDING") => ({
  approval_code: "APCX", approval_name: "daily expenses&日常费用申请单", instance_code: code, serial_number: serial,
  status, start_time: String(T0), end_time: "0", user_id: "u1", department_id: "d1",
  form: JSON.stringify([{ id: "w1", name: "金额", type: "amount", value: 100 }]),
  task_list: [{ id: "t1", node_name: "หัวหน้า", status: "PENDING", user_id: "u2", start_time: String(T0) }],
  timeline: [{ type: "START", create_time: String(T0), user_id: "u1" }],
});
const UP = "upload:daily expenses&日常费用申请单";

describe("ดึงตรงจาก Feishu: จับคู่ฟอร์ม", () => {
  let d;
  before(() => { d = require("../.test-build/lib/oa-export/feishu-direct.js"); });

  test("ตรง approval code / ชื่อเดียวกับฟอร์ม Excel / ชื่อที่ถูกตัดท้าย / ไม่เจอ", () => {
    const tables = [
      { table_id: "ABCD-1", name: "Vat税金" },
      { table_id: UP, name: "daily expenses&日常费用申请单" },
      { table_id: "upload:物流费&税金申请单ภาษีนำเข้า+ค่าธรรมเนีย", name: "物流费&税金申请单ภาษีนำเข้า+ค่าธรรมเนีย" },
      { table_id: "upload:Vat", name: "Vat" },
    ];
    assert.equal(d.matchLocalTable("ABCD-1", "อะไรก็ได้", tables), "ABCD-1");
    assert.equal(d.matchLocalTable("X", "Daily Expenses&日常费用申请单 ", tables), UP);
    assert.equal(d.matchLocalTable("X", "物流费&税金申请单ภาษีนำเข้า+ค่าธรรมเนียมนำเข้า", tables), "upload:物流费&税金申请单ภาษีนำเข้า+ค่าธรรมเนีย");
    assert.equal(d.matchLocalTable("X", "ฟอร์มใหม่ที่ไม่เคยมี", tables), null);
    assert.equal(d.matchLocalTable("X", "Vat税金ใหม่", [{ table_id: "upload:Vat", name: "Vat" }]), null, "ชื่อสั้นไม่เดาแบบขึ้นต้น");
    assert.equal(d.matchLocalTable("X", "", tables), null);
  });

  test("key ของฟอร์มจาก Excel", () => {
    assert.equal(d.uploadKey(UP, "202612140001"), `${UP}:202612140001`);
    assert.equal(d.uploadKey("ABCD-1", "202612140001"), null);
    assert.equal(d.uploadKey(UP, ""), null);
  });

  test("ย้อนหลังปิดไว้เป็นค่าเริ่มต้น", () => {
    delete process.env.FEISHU_BACKFILL;
    assert.equal(d.backfillEnabled(), false);
    process.env.FEISHU_BACKFILL = "true";
    assert.equal(d.backfillEnabled(), true);
    delete process.env.FEISHU_BACKFILL;
  });
});

describe("ดึงตรงจาก Feishu: เอกสารจาก Excel ไม่เกิดซ้ำ และรอบไม่หนักเกิน", () => {
  let d;
  const realFetch = global.fetch;
  const byCode = {};
  let listed = [];
  const calls = { list: 0, detail: 0, approvals: 0 };

  before(async () => {
    process.env.FEISHU_BASE_APP_ID = "test-app";
    process.env.FEISHU_BASE_APP_SECRET = "test-secret";
    process.env.FEISHU_BASE_DOMAIN = "https://feishu.test";
    process.env.FEISHU_APPROVAL_CODES = "APCX";
    delete process.env.FEISHU_BACKFILL;
    global.fetch = async (url) => {
      const u = String(url);
      const json = (data) => new Response(JSON.stringify({ code: 0, msg: "ok", ...data }), { headers: { "content-type": "application/json" } });
      if (u.includes("/auth/v3/tenant_access_token")) return json({ tenant_access_token: "t", expire: 7200 });
      if (u.includes("/approval/v4/approvals/")) { calls.approvals++; return json({ data: { approval_name: "daily expenses&日常费用申请单" } }); }
      if (u.includes("/approval/v4/instances?")) {
        calls.list++;
        const start = Number(new URL(u).searchParams.get("start_time"));
        if (start < Date.now() - 61 * 86400_000) throw new Error("ไม่ควรดึงย้อนหลังเกิน 60 วัน");
        return json({ data: { instance_code_list: calls.list === 1 ? listed : [], has_more: false } });
      }
      if (u.includes("/approval/v4/instances/")) {
        calls.detail++;
        const code = decodeURIComponent(u.split("/approval/v4/instances/")[1].split("?")[0]);
        return json({ data: byCode[code] });
      }
      if (u.includes("/contact/v3/users/batch")) return json({ data: { items: [] } });
      if (u.includes("/contact/v3/departments/")) return json({ data: { department: { name: "ฝ่ายขาย" } } });
      throw new Error("unexpected fetch " + u);
    };
    d = require("../.test-build/lib/oa-export/feishu-direct.js");
    for (const t of ["feishu_records", "oa_change_log", "oa_files", "oa_feishu_seen"]) await h.db.prepare(`DELETE FROM ${t}`).run();
    await h.db.prepare("DELETE FROM app_meta WHERE key LIKE 'feishu_%'").run();
    await h.db.prepare("DELETE FROM feishu_tables").run();
    await h.db
      .prepare(`INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at) VALUES (?, 'oa-export', 'daily expenses&日常费用申请单', 0, utc_now_text())`)
      .run(UP);
    const ins = (key, doc) => h.db
      .prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES (?, ?, ?::jsonb, 1, 'lark', utc_now_text())`)
      .run(UP, key, JSON.stringify(doc));
    // ใบเดิมจาก Excel: ไม่มี instance code เลย (approval ยังเป็น null)
    await ins(`${UP}:S1`, { oa_key: `${UP}:S1`, form_code: UP, serial: "S1", status: "审批中", fields: { 申请编号: "S1", 申请状态: "审批中", "Amount&金额": "100" }, approval: null,
      attachments: { files: [{ id: 7, name: "inv.pdf" }] } });
    // ใบเดิมที่ OA File Check อ่านจาก Lark แล้ว: instance code อยู่ใน approval (serial ในเครื่องไม่ตรงกับ Feishu)
    await ins(`${UP}:OLDKEY`, { oa_key: `${UP}:OLDKEY`, form_code: UP, serial: "OLDKEY", status: "审批中", fields: { 申请编号: "OLDKEY" }, approval: { instance_code: "I2" } });
    byCode.I1 = mk("I1", "S1", "APPROVED");
    byCode.I2 = mk("I2", "S2", "REJECTED");
    for (let i = 3; i <= 8; i++) byCode[`I${i}`] = mk(`I${i}`, `S${i}`);
    listed = Object.keys(byCode);
  });
  after(() => { global.fetch = realFetch; delete process.env.FEISHU_APPROVAL_CODES; });

  test("รอบเดียว: จับคู่ฟอร์ม Excel · ใช้แถวเดิม · อ่านไม่เกินโควตา · ไม่ดึงย้อนหลัง", async () => {
    const r = await d.syncFeishuDirect({ source: "test", maxReads: 4 });
    assert.equal(r.forms, 1);
    assert.equal(r.listed, 8);
    assert.equal(r.read, 4, JSON.stringify(r));
    assert.match(r.stopped, /อ่านครบ 4/);
    assert.deepEqual(r.backfilling, []);

    const tables = await h.db.prepare(`SELECT table_id FROM feishu_tables ORDER BY table_id`).all();
    assert.deepEqual(tables.map((t) => t.table_id), [UP], "ไม่สร้างตารางฟอร์มใหม่ซ้ำกับฟอร์ม Excel");
    const map = JSON.parse((await h.db.prepare(`SELECT value FROM app_meta WHERE key = 'feishu_formmap'`).get()).value);
    assert.equal(map.APCX.table_id, UP);

    const rows = await h.db.prepare(`SELECT record_id, r_status, fields FROM feishu_records ORDER BY record_id`).all();
    const keys = rows.map((x) => x.record_id);
    assert.ok(!keys.some((k) => k.startsWith("fs:")), "ไม่มีแถว fs: สำหรับฟอร์ม Excel: " + keys);
    const s1 = rows.find((x) => x.record_id === `${UP}:S1`);
    assert.equal(s1.r_status, "已通过", "แถวเดิมจับคู่ด้วย 申请编号");
    assert.equal(s1.fields.attachments.files[0].id, 7, "ไฟล์แนบเดิมยังอยู่");
    const s2 = rows.find((x) => x.record_id === `${UP}:OLDKEY`);
    assert.equal(s2.r_status, "已拒绝", "แถวเดิมจับคู่ด้วย approval.instance_code");
    assert.equal(rows.length, 4, "2 แถวเดิม + 2 ใบใหม่ (I3, I4)");
    const fresh = rows.find((x) => x.record_id === `${UP}:S3`);
    assert.ok(fresh, "ใบใหม่ใช้ key แบบเดียวกับที่ OA File Check จะส่งมา");
    assert.ok(fresh.fields.live, "ใบใหม่ติด live กันรอบ Export ทับสถานะ");
  });

  test("รอบถัดไปไล่ต่อจากที่ค้าง และไม่ถามชื่อฟอร์มซ้ำ", async () => {
    const before = calls.approvals;
    calls.list = 0;
    const r = await d.syncFeishuDirect({ source: "test", maxReads: 50 });
    assert.equal(calls.approvals, before, "ใช้ฟอร์มที่จำไว้");
    // I1/I2 ปิดแล้ว (อ่านซ้ำวันละครั้ง) · I3/I4 ค้างอยู่แต่เพิ่งอ่าน (อ่านซ้ำทุกชั่วโมง) · I5–I8 ยังไม่เคยอ่าน
    assert.equal(r.queued, 4, JSON.stringify(r));
    assert.equal(r.read, 4, JSON.stringify(r));
    assert.equal(r.stopped, "");
    const n = await h.db.prepare(`SELECT COUNT(*)::int n FROM feishu_records`).get();
    assert.equal(n.n, 8);
  });

  test("ใบใหม่ได้อ่านก่อนเสมอ แม้มีใบค้างรออ่านซ้ำเต็มโควตา", async () => {
    // ทำให้ทุกใบที่อ่านแล้วถึงเวลาอ่านซ้ำ แล้วเพิ่มใบใหม่ท้ายรายการ
    await h.db.prepare(`UPDATE oa_feishu_seen SET checked_ms = 1`).run();
    byCode.I10 = mk("I10", "S10");
    listed = Object.keys(byCode).filter((k) => k !== "I9");
    calls.list = 0;
    const r = await d.syncFeishuDirect({ source: "test", maxReads: 1 });
    assert.equal(r.read, 1);
    const row = await h.db.prepare(`SELECT record_id FROM feishu_records WHERE record_id = ?`).get(`${UP}:S10`);
    assert.ok(row, "ใบใหม่ถูกอ่านก่อนใบค้าง");
  });

  test("ใบที่มีในเครื่องแล้วและจบแล้ว → ไม่อ่านรายละเอียดซ้ำ", async () => {
    await h.db.prepare(`UPDATE oa_feishu_seen SET checked_ms = ?`).run(Date.now()); // ใบอื่นเพิ่งอ่าน ไม่ถึงรอบ
    await h.db
      .prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES (?, ?, ?::jsonb, 1, 'lark', utc_now_text())`)
      .run(UP, `${UP}:DONE1`, JSON.stringify({ oa_key: `${UP}:DONE1`, form_code: UP, serial: "DONE1", status: "已通过", fields: { 申请编号: "DONE1", 申请状态: "已通过" }, approval: { instance_code: "IDONE" } }));
    byCode.IDONE = mk("IDONE", "DONE1", "APPROVED");
    listed = ["IDONE"];
    calls.list = 0;
    const before = calls.detail;
    const r = await d.syncFeishuDirect({ source: "test", maxReads: 10 });
    assert.equal(r.skippedLocal, 1, JSON.stringify(r));
    assert.equal(r.read, 0);
    assert.equal(calls.detail, before, "ไม่เรียกอ่านรายละเอียด");
    const r2 = await d.syncFeishuDirect({ source: "test", maxReads: 10 });
    assert.equal(r2.read, 0, "รอบถัดไปก็ไม่อ่าน");
    assert.equal(r2.skippedLocal, 0, "จดไว้แล้ว ไม่ต้องค้นซ้ำ");
  });

  test("event ของใบที่ไม่รู้ฟอร์ม → เข้าตารางฟอร์ม Excel ที่จับคู่ไว้", async () => {
    byCode.I9 = mk("I9", "S9");
    assert.equal(await d.syncOneInstance("I9"), "added");
    const row = await h.db.prepare(`SELECT table_id, record_id FROM feishu_records WHERE record_id = ?`).get(`${UP}:S9`);
    assert.equal(row.table_id, UP);
  });
});
