const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ดึงเอกสาร OA ตรงจาก Feishu — สิ่งที่ต้องไม่พัง:
 * 1) แปลงข้อมูลให้ได้ช่องระบบชื่อเดียวกับเดิม (dashboard/ตัวกรอง/ยอดเงินอ่านจากช่องเหล่านี้)
 * 2) เอกสารเดิมจาก OA File Check ใช้แถวเดิม ไม่เกิดเอกสารซ้ำ และไม่ทำไฟล์แนบ/ผล AI เดิมหาย
 * 3) ไฟล์แนบทั้งในฟอร์ม ในตารางรายการ และในความคิดเห็น ถูกเก็บครบ
 * 4) กติกาว่าใบไหนต้องอ่านซ้ำ (ใบค้าง = ทุกรอบ · ใบปิด = วันละครั้ง)
 */

const T0 = Date.parse("2026-12-14T03:00:00Z");
const inst = {
  approval_code: "APC1",
  approval_name: "ขอซื้อ",
  instance_code: "INS-1",
  serial_number: "202612140001",
  status: "PENDING",
  start_time: String(T0),
  end_time: "0",
  user_id: "u_req",
  department_id: "d1",
  form: JSON.stringify([
    { id: "w1", name: "主题", type: "input", value: "ซื้อหมึก" },
    { id: "w2", name: "金额", type: "amount", value: 1250.5 },
    { id: "w3", name: "附件", type: "attachmentV2", value: ["https://f.example/a1", "https://f.example/a2"], ext: "inv.pdf,quote.xlsx" },
    { id: "w4", name: "日期", type: "dateInterval", value: { start: "2026-12-01", end: "2026-12-03" } },
    { id: "w5", name: "明细", type: "fieldList", value: [[{ id: "c1", name: "รายการ", type: "input", value: "หมึก" }, { id: "c2", name: "รูป", type: "image", value: ["https://f.example/img1"] }]] },
  ]),
  task_list: [
    { id: "t1", node_name: "หัวหน้า", status: "APPROVED", user_id: "u_boss", start_time: String(T0), end_time: String(T0 + 60_000) },
    { id: "t2", node_name: "การเงิน", status: "PENDING", user_id: "u_fin", start_time: String(T0 + 60_000) },
  ],
  comment_list: [{ id: "cm1", user_id: "u_boss", comment: "ok", create_time: String(T0 + 30_000), files: [{ url: "https://f.example/c1", title: "memo.pdf", file_size: 10 }] }],
  timeline: [
    { type: "START", create_time: String(T0), user_id: "u_req" },
    { type: "PASS", create_time: String(T0 + 60_000), user_id: "u_boss", task_id: "t1", comment: '{"text":"อนุมัติ"}' },
  ],
};
const names = { u_req: "สมชาย", u_boss: "วิชัย", u_fin: "อรทัย" };

describe("ดึงเอกสาร OA ตรงจาก Feishu: แปลงข้อมูล", () => {
  let d;
  before(() => { d = require("../.test-build/lib/oa-export/feishu-direct.js"); });

  test("ช่องระบบและช่องในฟอร์ม", () => {
    const doc = d.instanceToDoc(inst, { oaKey: "fs:INS-1", formCode: "F1", formName: "ขอซื้อ", names, dept: "ขาย" });
    assert.equal(doc.status, "审批中");
    assert.equal(doc.fields["发起时间"], "2026-12-14 10:00:00", "เวลาไทย");
    assert.equal(doc.fields["完成时间"], "");
    assert.equal(doc.fields["审批节点"], "การเงิน");
    assert.equal(doc.fields["当前处理人"], "อรทัย");
    assert.equal(doc.fields["发起人"], "สมชาย");
    assert.equal(doc.fields["发起人部门"], "ขาย");
    assert.equal(doc.fields["金额"], "1250.5");
    assert.equal(doc.fields["附件"], "2 file(s)");
    assert.equal(doc.fields["日期"], "2026-12-01 ~ 2026-12-03");
    assert.deepEqual(JSON.parse(doc.fields["明细"]), [{ "รายการ": "หมึก", "รูป": "1 file(s)" }]);
    assert.equal(doc.fields.instance_code, "INS-1");
  });

  test("timeline: ผู้ทำ ขั้น ความเห็น และคิวที่รออยู่", () => {
    const doc = d.instanceToDoc(inst, { oaKey: "fs:INS-1", formCode: "F1", formName: "", names });
    const tl = doc.approval.timeline;
    assert.deepEqual(tl.map((t) => t.type), ["START", "PASS", "PENDING"]);
    assert.equal(tl[1].by.name, "วิชัย");
    assert.equal(tl[1].node, "หัวหน้า");
    assert.equal(tl[1].comment, "อนุมัติ", "ความเห็นที่เป็น JSON ถูกแกะเป็นข้อความ");
    assert.equal(tl[2].people[0].name, "อรทัย");
    assert.equal(doc.approval.sender.name, "สมชาย");
    assert.equal(doc.form_name, "ขอซื้อ", "ไม่มีชื่อฟอร์มในเครื่อง → ใช้ชื่อจาก Feishu");
  });

  test("ใบที่จบแล้ว: ล้างคิว ใส่วันที่เสร็จ ไม่มีแถว PENDING", () => {
    const end = Date.parse("2026-12-15T02:30:00Z");
    const doc = d.instanceToDoc({ ...inst, status: "APPROVED", end_time: String(end) }, { oaKey: "x", formCode: "F1", formName: "", names });
    assert.equal(doc.status, "已通过");
    assert.equal(doc.fields["完成时间"], "2026-12-15 09:30:00");
    assert.equal(doc.fields["当前处理人"], "");
    assert.equal(doc.approval.ended_at, "2026-12-15 09:30:00");
    assert.ok(!doc.approval.timeline.some((t) => t.type === "PENDING"));
  });

  test("ใช้ชื่อช่องที่เรียนรู้จากเอกสารเดิม", () => {
    const widgets = d.parseForm(inst.form);
    const map = d.learnKeyMap(widgets, { "topic&主题": "ซื้อหมึก", "Amount&金额": "1250.5", "其他": "x" });
    assert.equal(map.w1, "topic&主题");
    assert.equal(map.w2, "Amount&金额");
    const doc = d.instanceToDoc(inst, { oaKey: "x", formCode: "F1", formName: "", names, keyMap: map });
    assert.equal(doc.fields["topic&主题"], "ซื้อหมึก");
    assert.equal(doc.fields["主题"], undefined);
  });

  test("เรียนรู้ชื่อช่องจากค่าที่ตรงกัน เมื่อชื่อไม่ตรง", () => {
    const map = d.learnKeyMap([{ id: "w9", name: "Remark", type: "textarea", value: "ด่วนมาก" }], { "备注": "ด่วนมาก", "อื่น": "" });
    assert.equal(map.w9, "备注");
  });

  test("ไฟล์แนบ: ในฟอร์ม ในตารางรายการ และในความคิดเห็น", () => {
    const files = d.collectFiles(inst);
    assert.deepEqual(files.map((f) => f.name), ["inv.pdf", "quote.xlsx", "รูป-1", "memo.pdf"], "ชื่อจาก ext · ไม่มีชื่อ → ชื่อช่อง-ลำดับ");
    assert.equal(files[3].source, "comment");
    assert.ok(new Set(files.map((f) => f.src_key)).size === 4, "src_key ไม่ซ้ำ");
  });

  test("กติกาอ่านซ้ำ", () => {
    const now = T0;
    assert.equal(d.needsRead(undefined, now), true, "ใบใหม่");
    assert.equal(d.needsRead({ status: "PENDING", checked_ms: now - 10 * 60_000 }, now), false, "ใบค้าง เพิ่งอ่าน 10 นาที");
    assert.equal(d.needsRead({ status: "PENDING", checked_ms: now - 61 * 60_000 }, now), true, "ใบค้าง เกินชั่วโมง");
    assert.equal(d.needsRead({ status: "APPROVED", checked_ms: now - 3600_000 }, now), false, "ใบปิด เพิ่งอ่าน");
    assert.equal(d.needsRead({ status: "APPROVED", checked_ms: now - 25 * 3600_000 }, now), false, "ใบปิดที่ดึงแล้ว ไม่ดึงซ้ำ");
    // ใบค้างอ่านซ้ำห่างขึ้นตามอายุใบ (18 ธ.ค. 69: คิวค้าง ~850 ทุกรอบ)
    const H = 3600_000, D = 24 * H;
    const pend = (checkedAgo, age) => d.needsRead({ status: "PENDING", checked_ms: now - checkedAgo, start_ms: age === undefined ? 0 : now - age }, now);
    assert.equal(pend(61 * 60_000, 2 * D), true, "ยื่น 2 วัน: ทุกชั่วโมง");
    assert.equal(pend(2 * H, 10 * D), false, "ยื่น 10 วัน: ยังไม่ถึง 6 ชม.");
    assert.equal(pend(6 * H, 10 * D), true, "ยื่น 10 วัน: ครบ 6 ชม.");
    assert.equal(pend(12 * H, 45 * D), false, "ยื่น 45 วัน: ยังไม่ถึงวัน");
    assert.equal(pend(D, 45 * D), true, "ยื่น 45 วัน: วันละครั้ง");
    assert.equal(pend(61 * 60_000, undefined), true, "ไม่รู้เวลายื่น: ทุกชั่วโมงเหมือนเดิม");
    assert.equal(d.localToLark("已通过"), "APPROVED");
    assert.equal(d.localToLark("已拒绝"), "REJECTED");
    assert.equal(d.localToLark("已撤回"), "CANCELED");
    assert.equal(d.localToLark("审批中"), "PENDING");
    assert.equal(d.localToLark(null), "PENDING", "ไม่รู้สถานะ → อ่าน");
  });

  test("ลำดับอ่าน: ใบที่ไม่เคยอ่านก่อน แล้วใบที่อ่านไว้นานสุด", () => {
    const q = [{ id: "b", seen: { checked_ms: 200 } }, { id: "new1" }, { id: "a", seen: { checked_ms: 100 } }, { id: "new2" }];
    assert.deepEqual(d.readOrder(q).map((x) => x.id), ["new1", "new2", "a", "b"]);
  });

  test("แบ่งช่วงเวลาไม่เกิน 30 วัน และอ่านรายการฟอร์มจาก env", () => {
    const day = 24 * 3600_000;
    const c = d.chunks(0, 60 * day);
    assert.equal(c.length, 2);
    assert.deepEqual(c[1], [30 * day, 60 * day]);
    assert.equal(d.chunks(0, 61 * day).length, 3);
    assert.deepEqual(d.parseApprovalCodes(" A, B\nC ,A "), ["A", "B", "C"]);
    assert.deepEqual(d.parseApprovalCodes(undefined), []);
  });

  test("เดาชนิดไฟล์", () => {
    assert.equal(d.guessMime("a.PDF", "application/octet-stream"), "application/pdf");
    assert.equal(d.guessMime("a.bin", "image/png; charset=x"), "image/png");
    assert.equal(d.guessMime("noext", null), "application/octet-stream");
  });
});

describe("ดึงเอกสาร OA ตรงจาก Feishu: เขียนลงฐานข้อมูล", () => {
  let d, sync;
  const realFetch = global.fetch;
  let current;

  before(async () => {
    process.env.FEISHU_BASE_APP_ID = "test-app";
    process.env.FEISHU_BASE_APP_SECRET = "test-secret";
    process.env.FEISHU_BASE_DOMAIN = "https://feishu.test";
    global.fetch = async (url) => {
      const u = String(url);
      const json = (data) => new Response(JSON.stringify({ code: 0, msg: "ok", ...data }), { headers: { "content-type": "application/json" } });
      if (u.includes("/auth/v3/tenant_access_token")) return json({ tenant_access_token: "t", expire: 7200 });
      if (u.includes("/approval/v4/instances/")) return json({ data: current });
      if (u.includes("/contact/v3/users/batch")) return json({ data: { items: Object.entries(names).map(([user_id, name]) => ({ user_id, name })) } });
      if (u.includes("/contact/v3/departments/")) return json({ data: { department: { name: "ฝ่ายขาย" } } });
      throw new Error("unexpected fetch " + u);
    };
    d = require("../.test-build/lib/oa-export/feishu-direct.js");
    sync = require("../.test-build/lib/oa-export/sync.js");
    for (const t of ["feishu_records", "oa_change_log", "oa_files", "oa_feishu_seen"]) await h.db.prepare(`DELETE FROM ${t}`).run();
    await h.db.prepare("DELETE FROM app_meta WHERE key LIKE 'feishu_%'").run();
    await h.db
      .prepare(`INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at) VALUES ('F1', 'oa-export', 'ขอซื้อ', 0, utc_now_text()) ON CONFLICT (table_id) DO NOTHING`)
      .run();
  });
  after(() => { global.fetch = realFetch; });

  const row = (code) => h.db.prepare(`SELECT record_id, table_id, fields, r_status, r_dept, r_node FROM feishu_records WHERE fields->'fields'->>'instance_code' = ?`).all(code);

  test("ใบใหม่ → แถว fs: พร้อมคอลัมน์สำหรับตัวกรอง และรายการไฟล์รอดาวน์โหลด", async () => {
    current = { ...inst, instance_code: "NEW-1" };
    const r = await d.syncOneInstance("NEW-1", { code: "APC1", table_id: "F1", name: "ขอซื้อ", local: 1 });
    assert.equal(r, "added");
    const rows = await row("NEW-1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].record_id, "fs:NEW-1");
    assert.equal(rows[0].r_status, "审批中");
    assert.equal(rows[0].r_dept, "ฝ่ายขาย");
    assert.equal(rows[0].r_node, "อรทัย");
    const files = await h.db.prepare(`SELECT name, storage_name FROM oa_files WHERE instance_code = 'NEW-1' ORDER BY id`).all();
    assert.equal(files.length, 4);
    assert.ok(files.every((f) => f.storage_name === null), "ยังไม่ดาวน์โหลด");
    const seen = await h.db.prepare(`SELECT status, start_ms::float8 AS start_ms FROM oa_feishu_seen WHERE instance_code = 'NEW-1'`).get();
    assert.equal(seen.status, "PENDING");
    assert.equal(Number(seen.start_ms), T0, "จดเวลายื่นไว้ใช้กำหนดรอบอ่านซ้ำ");
  });

  test("อ่านซ้ำ → อัปเดตแถวเดิม ไม่เพิ่มแถว ไม่เพิ่มไฟล์ซ้ำ", async () => {
    current = { ...inst, instance_code: "NEW-1", status: "APPROVED", end_time: String(T0 + 3600_000) };
    assert.equal(await d.syncOneInstance("NEW-1", { code: "APC1", table_id: "F1", name: "ขอซื้อ", local: 1 }), "updated");
    const rows = await row("NEW-1");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].r_status, "已通过");
    const n = await h.db.prepare(`SELECT COUNT(*)::int n FROM oa_files WHERE instance_code = 'NEW-1'`).get();
    assert.equal(n.n, 4);
  });

  test("ใบเดิมจาก OA File Check → ใช้แถวเดิม คงไฟล์แนบ/ผล AI เดิม และเรียนรู้ชื่อช่อง", async () => {
    const old = {
      oa_key: "OA-OLD-1", form_code: "F1", form_name: "ขอซื้อ", serial: "S", status: "审批中", updated_at: "2026-12-14 10:00:00",
      fields: { instance_code: "OLD-1", approval_code: "APC1", "topic&主题": "ซื้อหมึก", "Amount&金额": "1250.5", 申请状态: "审批中" },
      attachments: { files: [{ id: 99, name: "x.pdf", download: "/api/export/v1/files/99", ai: { status: "done", final: { total: 1250.5 } } }] },
    };
    await h.db
      .prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES ('F1', 'OA-OLD-1', ?::jsonb, 1, 'lark', utc_now_text())`)
      .run(JSON.stringify(old));
    current = { ...inst, instance_code: "OLD-1", status: "REJECTED", end_time: String(T0 + 7200_000) };
    assert.equal(await d.syncOneInstance("OLD-1", { code: "APC1", table_id: "F1", name: "ขอซื้อ", local: 1 }), "updated");
    const rows = await row("OLD-1");
    assert.equal(rows.length, 1, "ไม่มีแถว fs: เพิ่ม");
    assert.equal(rows[0].record_id, "OA-OLD-1");
    assert.equal(rows[0].r_status, "已拒绝");
    assert.equal(rows[0].fields.attachments.files[0].id, 99, "ไฟล์แนบเดิมยังอยู่");
    assert.equal(rows[0].fields.fields["topic&主题"], "ซื้อหมึก");
    const map = JSON.parse((await h.db.prepare(`SELECT value FROM app_meta WHERE key = 'feishu_keymap'`).get()).value);
    assert.equal(map.APC1.w1, "topic&主题");

    // ใบใหม่ของฟอร์มเดียวกัน ใช้ชื่อช่องที่เรียนรู้แล้ว
    current = { ...inst, instance_code: "NEW-2" };
    await d.syncOneInstance("NEW-2", { code: "APC1", table_id: "F1", name: "ขอซื้อ", local: 1 });
    const n2 = (await row("NEW-2"))[0];
    assert.equal(n2.fields.fields["topic&主题"], "ซื้อหมึก");
    assert.equal(n2.fields.fields["Amount&金额"], "1250.5");
  });

  test("Export API ส่งใบที่ดึงตรงไว้แล้วมา → รวมเป็นแถวเดียว", async () => {
    const real = { oa_key: "OA-REAL-2", form_code: "F1", fields: { instance_code: "NEW-2" } };
    assert.equal(await sync.adoptDirectRow(real), true);
    const rows = await row("NEW-2");
    assert.deepEqual(rows.map((r) => r.record_id), ["OA-REAL-2"]);
    assert.equal(await sync.adoptDirectRow(real), false, "รอบถัดไปไม่มีอะไรต้องย้าย");
  });
});
