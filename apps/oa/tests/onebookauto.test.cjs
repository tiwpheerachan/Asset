const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ส่งเอกสาร OA ที่อนุมัติแล้วเข้า ONEBOOK อัตโนมัติ — สิ่งที่ต้องไม่พัง:
 * 1) เปิดใช้ครั้งแรกไม่ย้อนไปส่งเอกสารเก่าทั้งหมด
 * 2) ส่งเฉพาะใบที่อนุมัติแล้ว มียอดเงิน ไม่ถูกยกเลิก และไม่เคยส่ง (ไม่ส่งซ้ำ)
 * 3) ONEBOOK ล่ม → ไม่ข้ามใบนั้น รอบหน้าลองใหม่
 */

const F = "upload:daily expenses&日常费用申请单";
const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);

describe("ส่งเอกสารที่อนุมัติแล้วเข้า ONEBOOK อัตโนมัติ", () => {
  let a;
  const realFetch = global.fetch;
  const posted = [];
  const cancels = [];
  let failNext = false;

  const put = (key, doc) => h.db
    .prepare(
      `INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES (?, ?, ?::jsonb, 1, 'lark', utc_now_text())
       ON CONFLICT (table_id, record_id) DO UPDATE SET fields = EXCLUDED.fields`,
    )
    .run(F, key, JSON.stringify({ oa_key: key, form_code: F, form_name: "daily expenses", serial: key.split(":").pop(), ...doc }));

  before(async () => {
    process.env.ONEBOOK_URL = "https://onebook.test";
    process.env.ONEBOOK_SYNC_KEY = "test-key";
    process.env.ONEBOOK_AUTO_POST = "true";
    process.env.API_KEY = "test-api-key";
    process.env.APP_BASE_URL = "https://oa.test";
    global.fetch = async (url, init) => {
      const u = String(url);
      if (u === "https://onebook.test/api/integrations/oa-import/cancel") {
        assert.equal(init.headers["x-sync-key"], "test-key");
        cancels.push(JSON.parse(init.body));
        return new Response("{}", { headers: { "content-type": "application/json" } });
      }
      if (u === "https://onebook.test/api/integrations/oa-import") {
        assert.equal(init.headers["x-sync-key"], "test-key");
        if (failNext) { failNext = false; return new Response("down", { status: 503 }); }
        posted.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ id: `job-${posted.length}` }), { headers: { "content-type": "application/json" } });
      }
      throw new Error("unexpected fetch " + u);
    };
    a = require("../.test-build/lib/accounting/auto-post.js");
    for (const t of ["feishu_records", "oa_change_log", "oa_accounting"]) await h.db.prepare(`DELETE FROM ${t}`).run();
    await h.db.prepare("DELETE FROM app_meta WHERE key LIKE 'onebook_auto_%' OR key = 'oa_accounting_config'").run();
    await h.db
      .prepare(`INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at) VALUES (?, 'oa-export', 'daily expenses', 0, utc_now_text()) ON CONFLICT (table_id) DO NOTHING`)
      .run(F);
    // เอกสารเก่าที่อนุมัติไปแล้วก่อนเปิดใช้งาน
    await put(`${F}:OLD`, { status: "已通过", fields: { 金额: "900", 完成时间: "2026-12-01 10:00" } });
  });
  after(() => { global.fetch = realFetch; });

  test("ตัวช่วย: วันที่ และยอดเงิน", () => {
    assert.equal(a.dayOf("2026-12-16 09:30"), "20261216");
    assert.equal(a.dayOf(""), "");
    assert.equal(a.amountFor({ fields: { 金额: "1,250.50" } }), 1250.5);
    assert.equal(a.amountFor({ fields: { 金额: "0" } }), null);
    assert.equal(a.amountFor({ fields: { 金额: "10" } }, 300), 300, "ใช้ช่องยอดเงินที่ตั้งไว้ก่อน");
    assert.equal(a.amountFor({ fields: {}, attachments: { files: [{ ai: { final: { total: 77 } } }] } }), 77);
  });

  test("รอบแรก: เริ่มนับจากตอนนี้ ไม่ส่งเอกสารเก่า", async () => {
    const r = await a.autoPostApproved();
    assert.equal(r.started, true);
    assert.equal(posted.length, 0);
    const r2 = await a.autoPostApproved();
    assert.equal(r2.checked, 0, "เอกสารเก่าไม่อยู่ในคิว");
  });

  test("ส่งเฉพาะใบที่อนุมัติหลังเปิดใช้ มียอดเงิน ไม่ถูกยกเลิก", async () => {
    await put(`${F}:A`, { status: "审批中", fields: { 金额: "500" } });
    await put(`${F}:ZERO`, { status: "审批中", fields: { 金额: "0" } });
    await put(`${F}:CXL`, { status: "审批中", fields: { 金额: "100" }, flags: { cancelled: true } });
    await put(`${F}:A`, { status: "已通过", fields: { 金额: "500", 完成时间: `${today} 09:00` } });
    await put(`${F}:ZERO`, { status: "已通过", fields: { 金额: "0" } });
    await put(`${F}:CXL`, { status: "已通过", fields: { 金额: "100" }, flags: { cancelled: true } });
    // โผล่มาครั้งแรกในสถานะอนุมัติแล้ว: อนุมัติก่อนเปิดใช้ = ไม่ส่ง · อนุมัติวันนี้ = ส่ง
    await put(`${F}:LATEOLD`, { status: "已通过", fields: { 金额: "40", 完成时间: "2026-12-01 10:00" } });
    await put(`${F}:LATENEW`, { status: "已通过", fields: { 金额: "60", 完成时间: `${today} 10:00` } });

    const r = await a.autoPostApproved();
    assert.equal(r.posted, 2, JSON.stringify(r));
    assert.deepEqual(posted.map((p) => p.extracted.serial).sort(), ["A", "LATENEW"]);
    assert.equal(posted[0].source, "oa");
    assert.equal(posted[0].extracted.ai.doc_date, `${today}`, "doc_date จำเป็น: ไม่มีจาก AI ใช้วันที่อนุมัติ");
    assert.equal(posted[0].extracted.ai.grand_total, 500);
    const acc = await h.db.prepare(`SELECT oa_key, status, onebook_ref, amount, checked_by FROM oa_accounting ORDER BY oa_key`).all();
    assert.deepEqual(acc.map((x) => [x.oa_key.split(":").pop(), x.status, x.amount, x.checked_by]), [["A", "posted", 500, "auto"], ["LATENEW", "posted", 60, "auto"]]);
    assert.ok(acc.every((x) => x.onebook_ref.startsWith("job-")));
  });

  test("ไม่ส่งซ้ำ แม้สถานะเด้งกลับมาอนุมัติอีกครั้ง", async () => {
    await put(`${F}:A`, { status: "审批中", fields: { 金额: "500" } });
    await put(`${F}:A`, { status: "已通过", fields: { 金额: "500" } });
    const before = posted.length;
    const r = await a.autoPostApproved();
    assert.equal(r.posted, 0);
    assert.equal(posted.length, before);
  });

  test("ONEBOOK ล่ม → ใบนั้นไม่หาย รอบหน้าส่งใหม่", async () => {
    await put(`${F}:B`, { status: "审批中", fields: { 金额: "70" } });
    await put(`${F}:B`, { status: "已通过", fields: { 金额: "70" } });
    failNext = true;
    const r = await a.autoPostApproved();
    assert.equal(r.posted, 0);
    assert.equal(r.errors.length, 1);
    const r2 = await a.autoPostApproved();
    assert.equal(r2.posted, 1, JSON.stringify(r2));
    assert.equal(posted.at(-1).extracted.serial, "B");
  });

  test("ฟอร์มที่ตั้งไว้ว่าไม่ใช่งานบัญชี → ไม่ส่ง", async () => {
    await h.db.prepare(`INSERT INTO app_meta (key, value) VALUES ('oa_accounting_config', ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`)
      .run(JSON.stringify({ accounting: ["อีกฟอร์ม"], asset: [] }));
    await put(`${F}:C`, { status: "审批中", fields: { 金额: "80" } });
    await put(`${F}:C`, { status: "已通过", fields: { 金额: "80" } });
    const r = await a.autoPostApproved();
    assert.equal(r.posted, 0);
    assert.equal(r.skipped, 1);
  });

  test("ส่งอัตโนมัติปิดอยู่ จนกว่าจะตั้ง ONEBOOK_AUTO_POST=true", () => {
    delete process.env.ONEBOOK_AUTO_POST;
    assert.equal(a.autoPostEnabled(), false);
    process.env.ONEBOOK_AUTO_POST = "false";
    assert.equal(a.autoPostEnabled(), false);
    process.env.ONEBOOK_AUTO_POST = "true";
    assert.equal(a.autoPostEnabled(), true);
  });

  test("ลิงก์ไฟล์แนบสำหรับ ONEBOOK: เปิดได้ด้วยลายเซ็น แก้ id/หมดอายุ = เปิดไม่ได้", () => {
    const l = require("../.test-build/lib/onebook/file-link.js");
    assert.equal(l.fileIdOf("/api/oa-files/f12"), "f12");
    assert.equal(l.fileIdOf("https://x/api/export/v1/files/345"), "345");
    assert.equal(l.fileIdOf("nope"), null);
    const now = Date.UTC(2026, 11, 16);
    const u = new URL(l.signedFileUrl("/api/oa-files/f12", now));
    assert.equal(u.origin + u.pathname, "https://oa.test/api/oa-files/f12");
    const exp = u.searchParams.get("exp"), sig = u.searchParams.get("sig");
    assert.equal(l.verifyFileSig("f12", exp, sig, now), true);
    assert.equal(l.verifyFileSig("f13", exp, sig, now), false, "ใช้ลายเซ็นเปิดไฟล์อื่นไม่ได้");
    assert.equal(l.verifyFileSig("f12", String(Number(exp) + 1), sig, now), false);
    assert.equal(l.verifyFileSig("f12", exp, sig, now + 91 * 86400_000), false, "หมดอายุ 90 วัน");
    assert.equal(l.verifyFileSig("f12", exp, null, now), false);
  });

  test("ข้อมูลที่ส่งไป ONEBOOK มีลิงก์ไฟล์ที่เปิดได้", async () => {
    await put(`${F}:D`, { status: "审批中", fields: { 金额: "90" } });
    await put(`${F}:D`, { status: "已通过", fields: { 金额: "90" }, attachments: { files: [{ name: "r.pdf", download: "/api/oa-files/f7" }] } });
    await h.db.prepare("DELETE FROM app_meta WHERE key = 'oa_accounting_config'").run();
    await a.autoPostApproved();
    const f = posted.at(-1).extracted.files[0];
    assert.equal(f.name, "r.pdf");
    assert.match(f.url, /^https:\/\/oa\.test\/api\/oa-files\/f7\?exp=\d+&sig=/);
  });

  test("แปลงเป็นช่องที่ ONEBOOK ต้องการ: ใบกำกับ ผู้ขาย ภาษี รายการ แผนก ผู้อนุมัติ", () => {
    const p = require("../.test-build/lib/onebook/payload.js");
    assert.equal(p.isoDate("2026-12-16 09:30"), "2026-12-16");
    assert.equal(p.isoDate("16/12/2569"), "2026-12-16", "พ.ศ.");
    assert.equal(p.isoDate("2026年12月6日"), "2026-12-06");
    assert.equal(p.isoDate("ไม่มี"), null);
    const oa = {
      serial: "S1", form_name: "daily expenses", status: "已通过",
      fields: { 发起人: "Nok", 发起人部门: "Service", 发起时间: "2026-12-10 08:00", 完成时间: "2026-12-11 09:00", 税号: "0105555000001" },
      approval: { department: { name: "Service" }, ended_at: "2026-12-11 09:00", timeline: [
        { type: "START", by: { name: "Nok" }, time: "2026-12-10 08:00" },
        { type: "PASS", node: "หัวหน้า", by: { name: "Boss" }, time: "2026-12-11 09:00" },
      ] },
      attachments: { files: [
        { name: "slip.jpg", download: "/api/oa-files/f1", ai: { status: "done", final: { total: 10 } } },
        { name: "inv.pdf", download: "/api/oa-files/f2", ai: { status: "done", final: {
          doc_no: "IV-9", doc_date: "05/12/2026", seller: "ร้าน A", subtotal: 100, tax: 7, total: 107,
          items: [{ description: "กระดาษ", qty: 2, unit_price: 50, amount: 100 }] } } },
      ] },
    };
    const x = p.buildExtracted(oa, "k1", 107);
    assert.deepEqual(x.ai.doc_date, "2026-12-05");
    assert.equal(x.ai.doc_number, "IV-9");
    assert.equal(x.ai.vendor, "ร้าน A");
    assert.equal(x.ai.tax_id, "0105555000001");
    assert.deepEqual([x.ai.subtotal, x.ai.vat_amount, x.ai.grand_total], [100, 7, 107]);
    assert.deepEqual(x.ai.lines, [{ description: "กระดาษ", quantity: 2, unit_price: 50, line_amount: 100 }]);
    assert.equal(x.department, "Service");
    assert.equal(x.approved_at, "2026-12-11");
    assert.deepEqual(x.approvers, [{ name: "Boss", node: "หัวหน้า", at: "2026-12-11 09:00" }]);
    assert.equal(x.files.length, 2);
    // ไม่มี AI และไม่มีวันที่อนุมัติ → ใช้วันที่ยื่น · ยอดจากฟอร์ม
    const y = p.buildExtracted({ serial: "S2", fields: { 发起时间: "2026-12-01 10:00" } }, "k2", 50);
    assert.equal(y.ai.doc_date, "2026-12-01");
    assert.equal(y.ai.grand_total, 50);
    assert.deepEqual(y.ai.lines, []);
  });

  test("เอกสารถูกถอน/ปฏิเสธหลังส่งแล้ว → แจ้ง ONEBOOK ยกเลิก", async () => {
    await put(`${F}:E`, { status: "审批中", fields: { 金额: "55" } });
    await put(`${F}:E`, { status: "已通过", fields: { 金额: "55" } });
    await a.autoPostApproved();
    const ref = (await h.db.prepare("SELECT onebook_ref FROM oa_accounting WHERE oa_key = ?").get(`${F}:E`)).onebook_ref;
    await put(`${F}:E`, { status: "已撤回", fields: { 金额: "55" } });
    // ใบที่ไม่เคยส่ง ถูกปฏิเสธ → ไม่ต้องแจ้ง
    await put(`${F}:NEVER`, { status: "审批中", fields: { 金额: "5" } });
    await put(`${F}:NEVER`, { status: "已拒绝", fields: { 金额: "5" } });
    const r = await a.autoPostApproved();
    assert.equal(r.cancelled, 1, JSON.stringify(r));
    assert.deepEqual(cancels.at(-1).id, ref);
    assert.equal(cancels.at(-1).oa_key, `${F}:E`);
    const st = await h.db.prepare("SELECT status FROM oa_accounting WHERE oa_key = ?").get(`${F}:E`);
    assert.equal(st.status, "reversed");
  });
});
