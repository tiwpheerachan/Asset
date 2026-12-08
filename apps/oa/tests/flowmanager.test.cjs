const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { resolveFlow, managerAt } = require("../.test-build/lib/flow.js");

/** สายอนุมัติตามหัวหน้า (MANAGER) — ฟังก์ชันบริสุทธิ์ ไม่แตะฐานข้อมูล */
const u = (id, manager_id = null, extra = {}) => ({
  id, name: `U${id}`, manager_id, active: 1, department_id: 1, job_role: "NONE", position: "", avatar_url: "", ...extra,
});
// 1 ← 2 ← 3 ← 4 (4 เป็นผู้จัดทำ, หัวหน้าโดยตรง = 3, ชั้น 2 = 2, ชั้น 3 = 1)
const users = [u(1), u(2, 1), u(3, 2), u(4, 3)];
const node = (id, members, extra = {}) => ({
  id, template_id: 1, name: "", kind: "APPROVE", mode: "SEQUENTIAL", stage: "FINAL", sort_order: id,
  cond_field: "", cond_op: "", cond_value: "", active: 1, members, ...extra,
});
const mgr = (level) => ({ id: level, node_id: 0, source: "MANAGER", job_role: "", user_id: null, scope: "ANY", level });

describe("managerAt", () => {
  test("ชั้น 1/2/3", () => {
    assert.equal(managerAt(users, users[3], 1).id, 3);
    assert.equal(managerAt(users, users[3], 2).id, 2);
    assert.equal(managerAt(users, users[3], 3).id, 1);
  });
  test("เกินสายบังคับบัญชา → null", () => {
    assert.equal(managerAt(users, users[3], 4), null);
  });
  test("ข้อมูลวนเป็นวงกลมไม่ค้าง", () => {
    const loop = [u(1, 2), u(2, 1), u(5, 1)];
    assert.equal(managerAt(loop, loop[2], 5), null);
  });
  test("หัวหน้าที่ปิดบัญชีแล้ว → null", () => {
    const off = [u(1, null, { active: 0 }), u(2, 1)];
    assert.equal(managerAt(off, off[1], 1), null);
  });
});

describe("resolveFlow + MANAGER", () => {
  test("หัวหน้า 2 ชั้นเป็น 2 ขั้น", () => {
    const r = resolveFlow({
      nodes: [node(1, [mgr(1)]), node(2, [mgr(2)])], users, data: {}, requester: users[3],
    });
    assert.deepEqual(r.steps.map((s) => s.members[0].user_id), [3, 2]);
    assert.deepEqual(r.missingManager, []);
  });
  test("ไม่มีหัวหน้า → ฟ้อง missingManager", () => {
    const r = resolveFlow({ nodes: [node(1, [mgr(1)])], users, data: {}, requester: users[0] });
    assert.equal(r.steps.length, 0);
    assert.deepEqual(r.missingManager, [1]);
  });
  test("ขั้นสำเนา (CC) ขาดหัวหน้าไม่ฟ้อง", () => {
    const r = resolveFlow({ nodes: [node(1, [mgr(1)], { kind: "CC" })], users, data: {}, requester: users[0] });
    assert.deepEqual(r.missingManager, []);
  });
});
