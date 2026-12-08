const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { resolveFlow, pickNodes, PICK_KEY } = require("../.test-build/lib/flow.js");
const { parseForm } = require("../.test-build/lib/form.js");

/** ผู้จัดทำเลือกผู้อนุมัติเอง (PICK) */
const u = (id, extra = {}) => ({
  id, name: `U${id}`, manager_id: null, active: 1, department_id: 1, job_role: "NONE", position: "", avatar_url: "", ...extra,
});
const users = [u(1), u(2), u(3), u(9, { active: 0 })];
const pick = { id: 1, node_id: 10, source: "PICK", job_role: "", user_id: null, scope: "ANY", level: 1 };
const node = (extra = {}) => ({
  id: 10, template_id: 1, name: "ผู้อนุมัติที่เลือก", kind: "APPROVE", mode: "ALL", stage: "FINAL", sort_order: 1,
  cond_field: "", cond_op: "", cond_value: "", active: 1, members: [pick], ...extra,
});

describe("PICK", () => {
  test("ใช้คนที่ผู้จัดทำเลือก ตัดตัวเองและคนที่ปิดบัญชี", () => {
    const r = resolveFlow({
      nodes: [node()], users, requester: users[0],
      data: { [PICK_KEY]: { "10": [2, 1, 9, 3, 2] } },
    });
    assert.deepEqual(r.steps[0].members.map((m) => m.user_id), [2, 3]);
    assert.deepEqual(r.missingPick, []);
  });
  test("ยังไม่ได้เลือก → missingPick", () => {
    const r = resolveFlow({ nodes: [node()], users, requester: users[0], data: {} });
    assert.equal(r.steps.length, 0);
    assert.equal(r.missingPick[0].node_id, 10);
  });
  test("pickNodes คืนเฉพาะขั้นที่มี PICK", () => {
    assert.equal(pickNodes([node(), node({ id: 11, members: [] })], {}).length, 1);
  });
  test("parseForm อ่าน pick_<node> เป็น data.__pick", () => {
    const f = new FormData();
    f.append("pick_10", "2");
    f.append("pick_10", "3");
    f.append("pick_10", "3");
    f.append("pick_x", "5");
    const p = parseForm([], f, { requireFilled: false });
    assert.deepEqual(p.values[PICK_KEY], { "10": [2, 3] });
  });
});
