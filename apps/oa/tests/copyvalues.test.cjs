const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { copyableValues, ROW_ID } = require("../.test-build/lib/form.js");

/** คัดลอกไปยื่นใหม่ — ยกอะไรไปบ้าง และอะไรต้องไม่ยกไป */
const f = (field_key, type, extra = {}) => ({
  field_key, type, label: field_key, field_role: "", options: [], columns: [], ...extra,
});

describe("copyableValues", () => {
  const fields = [
    f("subject", "TEXT", { field_role: "TITLE" }),
    f("amount", "MONEY"),
    f("doc_date", "DATE", { field_role: "DATE" }),
    f("event", "DATE", { field_role: "EVENT_DATE" }),
    f("quote", "FILE"),
    f("photo", "IMAGE"),
    f("intro", "HEADING"),
    f("items", "TABLE", {
      columns: [
        { col_key: "name", type: "TEXT", options: [] },
        { col_key: "price", type: "MONEY", options: [] },
        { col_key: "proof", type: "FILE", options: [] },
      ],
    }),
  ];
  const saved = {
    subject: "ซื้อจอ", amount: "12000", doc_date: "2026-11-01", event: "2026-12-20",
    quote: "a.pdf", photo: "x.png", removed_field: "เก่า",
    items: [{ [ROW_ID]: "r1", name: "จอ", price: "6000", proof: "p.pdf" }],
  };
  const out = copyableValues(fields, saved);

  test("ยกช่องข้อความ/ตัวเลข/วันที่จัดงาน", () => {
    assert.equal(out.subject, "ซื้อจอ");
    assert.equal(out.amount, "12000");
    assert.equal(out.event, "2026-12-20");
  });
  test("ไม่ยกไฟล์ วันที่เอกสาร และช่องที่ไม่มีในฟอร์มแล้ว", () => {
    for (const k of ["quote", "photo", "doc_date", "removed_field", "intro"]) assert.ok(!(k in out), k);
  });
  test("ตาราง: ตัดคอลัมน์ไฟล์ และได้รหัสแถวใหม่", () => {
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].name, "จอ");
    assert.ok(!("proof" in out.items[0]));
    assert.ok(out.items[0][ROW_ID] && out.items[0][ROW_ID] !== "r1");
  });
});
