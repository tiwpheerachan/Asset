const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { nodeApplies, parseCondJson, nodeConditions } = require("../.test-build/lib/flow.js");

/** เงื่อนไขหลายข้อ AND/OR ของขั้นอนุมัติ */
const node = (extra = {}) => ({
  id: 1, template_id: 1, name: "", kind: "APPROVE", mode: "SEQUENTIAL", stage: "FINAL", sort_order: 1,
  cond_field: "", cond_op: "", cond_value: "", cond_json: "", active: 1, members: [], ...extra,
});
const J = (groups) => JSON.stringify(groups);

describe("เงื่อนไข AND/OR", () => {
  // (ยอด ≥ 50000 และ แผนก = การเงิน) หรือ (ประเภท = ลงทุน)
  const n = node({
    cond_json: J([
      [{ field: "amount", op: "GTE", value: "50,000" }, { field: "dept", op: "EQ", value: "การเงิน" }],
      [{ field: "type", op: "EQ", value: "ลงทุน" }],
    ]),
  });
  test("กลุ่มแรกจริงครบ", () => assert.equal(nodeApplies(n, { amount: 60000, dept: "การเงิน" }), true));
  test("กลุ่มแรกจริงข้อเดียว ไม่พอ", () => assert.equal(nodeApplies(n, { amount: 60000, dept: "ขาย" }), false));
  test("กลุ่มที่สองจริง", () => assert.equal(nodeApplies(n, { amount: 10, type: "ลงทุน" }), true));
  test("ไม่มีกลุ่มไหนจริง", () => assert.equal(nodeApplies(n, { amount: 10, type: "ทั่วไป" }), false));
  test("ช่องเลือกหลายค่า: เท่ากับ = มีค่านั้น", () => {
    const m = node({ cond_json: J([[{ field: "tags", op: "EQ", value: "IT" }]]) });
    assert.equal(nodeApplies(m, { tags: ["HR", "IT"] }), true);
    assert.equal(nodeApplies(m, { tags: ["HR"] }), false);
  });
  test("เงื่อนไขแบบเดิมข้อเดียวยังใช้ได้", () => {
    const old = node({ cond_field: "amount", cond_op: "LT", cond_value: "1000" });
    assert.equal(nodeApplies(old, { amount: 500 }), true);
    assert.equal(nodeApplies(old, { amount: 5000 }), false);
    assert.equal(nodeConditions(old).length, 1);
  });
  test("ไม่มีเงื่อนไข = ใช้เสมอ / ปิดขั้น = ไม่ใช้", () => {
    assert.equal(nodeApplies(node(), {}), true);
    assert.equal(nodeApplies(node({ active: 0 }), {}), false);
  });
  test("parseCondJson ทิ้งข้อไม่ครบ และ JSON เสีย", () => {
    assert.deepEqual(parseCondJson("not json"), []);
    assert.deepEqual(parseCondJson(J([[{ field: "", op: "EQ", value: "x" }], [{ field: "a", op: "BAD", value: "" }]])), []);
  });
});
