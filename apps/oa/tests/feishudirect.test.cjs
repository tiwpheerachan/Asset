const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ดึงเอกสาร OA ตรงจาก Feishu — สิ่งที่ต้องไม่พัง:
 * 1) แปลงข้อมูลจาก Feishu ให้ได้ช่องระบบชื่อเดียวกับ Export API (dashboard/ตัวกรองอ่านจากช่องเหล่านี้)
 * 2) พอ Export API ส่งเอกสารใบเดียวกันมา ต้องรวมเป็นแถวเดียว ไม่เกิดเอกสารซ้ำ
 */
describe("ดึงเอกสาร OA ตรงจาก Feishu", () => {
  let direct, sync;
  before(async () => {
    direct = require("../.test-build/lib/oa-export/feishu-direct.js");
    sync = require("../.test-build/lib/oa-export/sync.js");
    await h.db.prepare("DELETE FROM feishu_records").run();
    await h.db.prepare("DELETE FROM oa_change_log").run();
    await h.db
      .prepare(
        `INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at)
         VALUES ('F1', 'oa-export', 'ขอซื้อ', 0, utc_now_text()) ON CONFLICT (table_id) DO NOTHING`,
      )
      .run();
  });

  const inst = {
    approval_code: "APC1",
    instance_code: "INS-1",
    serial_number: "202612140001",
    status: "PENDING",
    start_time: String(Date.parse("2026-12-14T03:00:00Z")),
    end_time: "0",
    form: JSON.stringify([
      { id: "w1", name: "topic&主题", type: "input", value: "ซื้อหมึก" },
      { id: "w2", name: "金额", type: "amount", value: 1250.5 },
      { id: "w3", name: "附件", type: "attachmentV2", value: ["a", "b"] },
      { id: "w4", name: "日期", type: "dateInterval", value: { start: "2026-12-01", end: "2026-12-03" } },
    ]),
    task_list: [{ node_name: "หัวหน้า", status: "PENDING", user_id: "u1" }],
  };

  test("แปลงเป็นรูปแบบ Export API พร้อมช่องระบบ", () => {
    const d = direct.instanceToDoc(inst, { formCode: "F1", formName: "ขอซื้อ", applicant: "สมชาย", dept: "ขาย", pendingNames: "วิชัย" });
    assert.equal(d.oa_key, "fs:INS-1");
    assert.equal(d.status, "审批中");
    assert.equal(d.fields["发起时间"], "2026-12-14 10:00:00", "เวลาไทย");
    assert.equal(d.fields["完成时间"], "");
    assert.equal(d.fields["审批节点"], "หัวหน้า");
    assert.equal(d.fields["当前处理人"], "วิชัย");
    assert.equal(d.fields["发起人部门"], "ขาย");
    assert.equal(d.fields["金额"], "1250.5");
    assert.equal(d.fields["附件"], "2 file(s)");
    assert.equal(d.fields["日期"], "2026-12-01 ~ 2026-12-03");
    assert.equal(d.fields.instance_code, "INS-1");
    assert.equal(d.fields.approval_code, "APC1");
  });

  test("เอกสารที่จบแล้ว: ล้างผู้ถือคิว ใส่วันที่เสร็จ", () => {
    const end = Date.parse("2026-12-15T02:30:00Z");
    const d = direct.instanceToDoc({ ...inst, status: "APPROVED", end_time: String(end) }, { formCode: "F1", formName: "ขอซื้อ", pendingNames: "วิชัย" });
    assert.equal(d.status, "已通过");
    assert.equal(d.fields["完成时间"], "2026-12-15 09:30:00");
    assert.equal(d.fields["当前处理人"], "");
    assert.equal(d.fields["审批节点"], "");
  });

  test("ฟอร์มเสีย/ว่าง ไม่ทำให้ล้ม", () => {
    assert.deepEqual(direct.parseForm("{not json"), []);
    assert.deepEqual(direct.parseForm(undefined), []);
  });

  test("Export API ส่งใบเดียวกันมา → รวมเป็นแถวเดียว ไม่นับเป็นเอกสารใหม่ซ้ำ", async () => {
    const d = direct.instanceToDoc(inst, { formCode: "F1", formName: "ขอซื้อ" });
    await h.db
      .prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES ('F1', ?, ?::jsonb, 1, 'lark', utc_now_text())`)
      .run(d.oa_key, JSON.stringify(d));

    const real = { oa_key: "OA-REAL-1", form_code: "F1", fields: { instance_code: "INS-1" } };
    assert.equal(await sync.adoptDirectRow(real), true);

    const rows = await h.db.prepare(`SELECT record_id FROM feishu_records WHERE fields->'fields'->>'instance_code' = 'INS-1'`).all();
    assert.deepEqual(rows.map((r) => r.record_id), ["OA-REAL-1"]);
    const news = await h.db.prepare(`SELECT oa_key FROM oa_change_log WHERE kind = 'new'`).all();
    assert.deepEqual(news.map((r) => r.oa_key), ["OA-REAL-1"], "ประวัติย้ายตาม ไม่มี fs: ค้าง");

    // เรียกซ้ำ (รอบถัดไป) ไม่มีอะไรต้องย้าย
    assert.equal(await sync.adoptDirectRow(real), false);
  });

  test("มีแถวจริงอยู่แล้ว + แถว fs: ค้าง → ลบแถว fs: ทิ้ง", async () => {
    const d = direct.instanceToDoc({ ...inst, instance_code: "INS-1" }, { formCode: "F1", formName: "ขอซื้อ" });
    await h.db
      .prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES ('F1', ?, ?::jsonb, 1, 'lark', utc_now_text())`)
      .run(d.oa_key, JSON.stringify(d));
    await sync.adoptDirectRow({ oa_key: "OA-REAL-1", form_code: "F1", fields: { instance_code: "INS-1" } });
    const n = await h.db.prepare(`SELECT COUNT(*)::int n FROM feishu_records WHERE record_id LIKE 'fs:%'`).get();
    assert.equal(n.n, 0);
  });
});
