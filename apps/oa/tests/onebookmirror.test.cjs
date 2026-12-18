const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * ส่งเอกสาร OA ที่อนุมัติแล้วเข้า oa_documents ของ ONEBOOK (เดิมเป็นสคริปต์ที่ต้องรันเองจากเครื่อง)
 * 1) ยอดช่องที่มีหลายจำนวน ("12,232 / 305,338") เคยถูกต่อกันจนได้ 10^100 ในหน้า /oa ของ ONEBOOK
 * 2) ส่งเฉพาะใบที่อนุมัติแล้ว และรอบปกติเฉพาะใบที่เพิ่งเปลี่ยน
 * 3) รอบเต็มที่หมดเวลาต้องบอกจุดทำต่อ และทำต่อแล้วไม่ข้ามใบ
 */

describe("แปลงยอด", () => {
  let m;
  before(() => { m = require("../.test-build/lib/onebook/mirror.js"); });

  test("เอาเฉพาะจำนวนแรก ไม่ต่อตัวเลขหลายจำนวนเข้าด้วยกัน", () => {
    assert.equal(m.parseAmount("12,232 / 305,338 / 143,190"), 12232);
    assert.equal(m.parseAmount("฿1,234.50"), 1234.5);
    assert.equal(m.parseAmount(-500), -500);
    assert.equal(m.parseAmount(["7,000", "8,000"]), 7000);
    assert.equal(m.parseAmount("ไม่มียอด"), null);
    assert.equal(m.parseAmount("0"), null);
    assert.equal(m.parseAmount("1".repeat(20)), null, "ยอดเกินล้านล้านถือว่าอ่านผิด");
  });

  test("mapRow ดึงช่องยอด ผู้ยื่น วันที่ และผล AI", () => {
    const r = m.mapRow("T1", "rec1", {
      serial: "S1", form_name: "ขอซื้อ", status: "已通过", flags: { cancelled: "true" },
      fields: { "发起人": "สมชาย", "发起时间": "2026-12-01 09:00", "总额": "12,232 / 305,338" },
      attachments: { files: [{ ai: { final: { total: 100, doc_no: "INV1", seller: "ร้าน" } } }, { ai: { final: { total: 50 } } }, {}] },
    });
    assert.equal(r.oa_key, "rec1");
    assert.equal(r.form_code, "T1");
    assert.equal(r.cancelled, true);
    assert.equal(r.applicant, "สมชาย");
    assert.equal(r.submit_date, "2026-12-01");
    assert.equal(r.amount_form, 12232);
    assert.equal(r.amount_ai, 150);
    assert.equal(r.files_count, 3);
    assert.equal(r.ai_doc_no, "INV1");
  });
});

describe("ส่งเข้า ONEBOOK", () => {
  let m;
  const sent = [];
  const origFetch = global.fetch;

  const add = (id, status, syncedAt) =>
    h.db
      .prepare(`INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at) VALUES ('M1', ?, ?::jsonb, 1, 'lark', ${syncedAt})`)
      .run(id, JSON.stringify({ status, fields: { "金额": "100" } }));

  before(async () => {
    process.env.ONEBOOK_SUPABASE_URL = "https://onebook.test/";
    process.env.ONEBOOK_SERVICE_KEY = "k";
    global.fetch = async (url, init) => {
      sent.push({ url: String(url), rows: JSON.parse(init.body) });
      return new Response(null, { status: 201 });
    };
    m = require("../.test-build/lib/onebook/mirror.js");
    await h.wipe();
    await h.db.prepare("DELETE FROM feishu_records WHERE table_id = 'M1'").run();
    await h.db
      .prepare(`INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at) VALUES ('M1', 'oa-export', 'ทดสอบ', 0, utc_now_text()) ON CONFLICT (table_id) DO NOTHING`)
      .run();
    await add("a-new", "已通过", "utc_now_text()");
    await add("b-old", "已通过", "utc_now_text('-10 days')");
    await add("c-pending", "审批中", "utc_now_text()");
  });
  after(() => { global.fetch = origFetch; });

  test("รอบปกติส่งเฉพาะใบอนุมัติที่เพิ่งเปลี่ยน ไปที่ oa_documents ด้วย on_conflict=oa_key", async () => {
    sent.length = 0;
    const r = await m.mirrorToOnebook({ sinceHours: 48 });
    assert.deepEqual(r, { matched: 1, pushed: 1, next: null, done: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://onebook.test/rest/v1/oa_documents?on_conflict=oa_key");
    assert.deepEqual(sent[0].rows.map((x) => x.oa_key), ["a-new"]);
  });

  test("รอบเต็มส่งทุกใบที่อนุมัติ หมดเวลาแล้วทำต่อจาก next ได้ครบ", async () => {
    for (let i = 0; i < 600; i++) await add(`z${String(i).padStart(4, "0")}`, "已通过", "utc_now_text()");
    sent.length = 0;
    const r1 = await m.mirrorToOnebook({ sinceHours: null, budgetMs: 0 });
    assert.equal(r1.done, false);
    assert.equal(r1.pushed, 500);
    const r2 = await m.mirrorToOnebook({ sinceHours: null, after: r1.next, budgetMs: 0 });
    assert.equal(r2.done, true);
    const keys = sent.flatMap((s) => s.rows.map((x) => x.oa_key));
    assert.equal(keys.length, 602);
    assert.equal(new Set(keys).size, 602, "ไม่ส่งซ้ำและไม่ข้ามใบ");
    assert.ok(!keys.includes("c-pending"));
  });

  test("ONEBOOK ตอบ error ต้องโยนออกมาให้ route รายงาน", async () => {
    global.fetch = async () => new Response("bad key", { status: 401 });
    await assert.rejects(m.mirrorToOnebook({ sinceHours: 48 }), /ONEBOOK 401: bad key/);
  });
});
