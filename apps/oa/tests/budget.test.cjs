const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");
const calc = require("../.test-build/lib/budget-calc.js");

/**
 * งบประมาณรายแผนก (รายปี)
 *
 * สิ่งที่ต้องไม่พัง: นับเฉพาะฟอร์มที่ติ๊กไว้ · ใช้แผนกตอนยื่นไม่ใช่แผนกปัจจุบัน ·
 * นับยอดที่รออนุมัติเป็นยอดจองไว้ · ไม่นับใบที่กำลังยื่นซ้ำ · ตัดปีตามเวลาไทย ·
 * และเงื่อนไข "เกินงบแผนก" เพิ่มขั้นอนุมัติได้จริงตอนส่ง
 */

function stubNext(sessionId) {
  const fake = (id, exports) => {
    require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
  };
  fake(require.resolve("next/headers"), {
    cookies: async () => ({ get: (k) => (k === "ia_session" ? { value: sessionId } : undefined) }),
  });
  fake(require.resolve("next/cache"), { revalidatePath: () => {}, revalidateTag: () => {} });
}

describe("คำนวณงบ (ฟังก์ชันล้วน)", () => {
  test("แยกใช้แล้ว/จองไว้ และไม่นับใบที่ถูกปฏิเสธ ยกเลิก หรือร่าง", () => {
    const u = calc.summarizeBudget(2027, 1000, [
      { status: "APPROVED", amount: 300 },
      { status: "PENDING", amount: 200 },
      { status: "PRELIM_APPROVED", amount: 50 },
      { status: "REJECTED", amount: 999 },
      { status: "CANCELLED", amount: 999 },
      { status: "DRAFT", amount: 999 },
      { status: "RETURNED", amount: 999 },
    ]);
    assert.equal(u.used, 300);
    assert.equal(u.reserved, 250);
    assert.equal(u.committed, 550);
    assert.equal(u.remaining, 450);
    assert.equal(u.usedCount, 1);
    assert.equal(u.reservedCount, 2);
  });

  test("ไม่ได้ตั้งงบ = ไม่คุม", () => {
    const u = calc.summarizeBudget(2027, null, [{ status: "APPROVED", amount: 5 }]);
    assert.equal(u.remaining, null);
    assert.equal(calc.overBudgetBy(u, 1e9), null);
  });

  test("เกินงบเท่าไร — พอดีงบไม่ถือว่าเกิน · ไม่มียอดไม่ทำให้เกิน", () => {
    const u = calc.summarizeBudget(2027, 1000, [{ status: "APPROVED", amount: 800 }]);
    assert.equal(calc.overBudgetBy(u, 200), null);
    assert.equal(calc.overBudgetBy(u, 250), 50);
    assert.equal(calc.overBudgetBy(u, null), null);
    const already = calc.summarizeBudget(2027, 1000, [{ status: "APPROVED", amount: 1200 }]);
    assert.equal(calc.overBudgetBy(already, 0), null);
    assert.equal(calc.overBudgetBy(already, 10), 210);
  });

  test("ปีงบตัดตามเวลาไทย ไม่ใช่ UTC", () => {
    // 31 ธ.ค. 2026 18:00 UTC = 1 ม.ค. 2027 01:00 เวลาไทย
    assert.equal(calc.bangkokYear(new Date("2026-12-31T18:00:00Z")), 2027);
    assert.equal(calc.bangkokYear(new Date("2026-12-31T16:59:00Z")), 2026);
    assert.deepEqual(calc.yearBoundsUtc(2027), ["2026-12-31 17:00:00", "2027-12-31 17:00:00"]);
  });
});

describe("ยอดใช้งบจากฐานข้อมูล", () => {
  let budget, deptA, deptB, user, tracked, untracked, year;

  before(async () => {
    await h.wipe();
    budget = require("../.test-build/lib/budget.js");
    year = calc.bangkokYear();
    deptA = await h.makeDept();
    deptB = await h.makeDept();
    user = await h.makeUser({ deptId: deptA });
    tracked = await h.makeTemplate();
    untracked = await h.makeTemplate();
    await h.db.prepare("UPDATE form_templates SET budget_tracked = 1 WHERE id = ?").run(tracked);
    await budget.setDeptBudget(deptA, year, 10000, user.id);
  });

  const req = async (tpl, status, amount, dept = deptA) => {
    const id = await h.makeRequest({ templateId: tpl, requesterId: user.id, status, amount });
    await h.db.prepare("UPDATE requests SET department_id = ? WHERE id = ?").run(dept, id);
    return id;
  };

  test("นับเฉพาะฟอร์มที่ติ๊ก · เฉพาะแผนกนั้น · แยกใช้แล้ว/จองไว้", async () => {
    await req(tracked, "APPROVED", 3000);
    const pending = await req(tracked, "PENDING", 2000);
    await req(tracked, "REJECTED", 9999);
    await req(untracked, "APPROVED", 9999);
    await req(tracked, "APPROVED", 9999, deptB);

    const u = await budget.deptBudgetUsage(deptA, year);
    assert.equal(u.budget, 10000);
    assert.equal(u.used, 3000);
    assert.equal(u.reserved, 2000);
    assert.equal(u.remaining, 5000);

    const without = await budget.deptBudgetUsage(deptA, year, pending);
    assert.equal(without.reserved, 0, "ไม่นับใบที่กำลังยื่นซ้ำ");
  });

  test("คำขอที่ยื่นปีก่อนไม่นับเข้าปีนี้", async () => {
    const before = (await budget.deptBudgetUsage(deptA, year)).used;
    const old = await req(tracked, "APPROVED", 4000);
    await h.db.prepare("UPDATE requests SET submitted_at = ? WHERE id = ?").run(`${year - 1}-06-01 03:00:00`, old);
    assert.equal((await budget.deptBudgetUsage(deptA, year)).used, before);
    assert.equal((await budget.deptBudgetUsage(deptA, year - 1)).used, 4000);
  });

  test("submitted_at แบบ ISO (ที่แอปเขียนจริง) ก็ตัดปีถูก", async () => {
    const id = await req(tracked, "APPROVED", 700);
    // 1 ม.ค. เวลาไทย 00:30 = 31 ธ.ค. 17:30 UTC ของปีก่อน
    await h.db.prepare("UPDATE requests SET submitted_at = ? WHERE id = ?").run(`${year - 1}-12-31T17:30:00.000Z`, id);
    const u = await budget.deptBudgetUsage(deptA, year);
    assert.ok(u.usedCount >= 2 && u.used >= 3700, "ต้องนับเข้าปีนี้ตามเวลาไทย");
  });

  test("แก้งบ และลบงบ = เลิกคุม", async () => {
    await budget.setDeptBudget(deptB, year, 500, user.id);
    await budget.setDeptBudget(deptB, year, 800, user.id);
    assert.equal(await budget.getDeptBudget(deptB, year), 800);
    await budget.setDeptBudget(deptB, year, null, user.id);
    assert.equal(await budget.getDeptBudget(deptB, year), null);
  });

  test("ฟอร์มไม่นับงบ หรือแผนกไม่ได้ตั้งงบ → ไม่มีอะไรให้แสดง", async () => {
    assert.equal(await budget.budgetForRequest({ templateId: untracked, deptId: deptA }), null);
    assert.equal(await budget.budgetForRequest({ templateId: tracked, deptId: deptB }), null);
    assert.equal(await budget.budgetForRequest({ templateId: tracked, deptId: null }), null);
    assert.ok(await budget.budgetForRequest({ templateId: tracked, deptId: deptA }));
  });
});

describe("ส่งคำขอ: บันทึกแผนก + ขั้นอนุมัติเมื่อเกินงบ", () => {
  let deptA, deptB, requester, approver, boss, tplId, submitRequestAction, year, budget;

  before(async () => {
    await h.wipe();
    budget = require("../.test-build/lib/budget.js");
    year = calc.bangkokYear();
    deptA = await h.makeDept();
    deptB = await h.makeDept();
    requester = await h.makeUser({ name: "ผู้ยื่นงบ", role: "ADMIN", deptId: deptA });
    approver = await h.makeUser({ name: "หัวหน้า" });
    boss = await h.makeUser({ name: "ผู้บริหาร" });
    tplId = await h.makeTemplate();
    await h.db.prepare("UPDATE form_templates SET budget_tracked = 1 WHERE id = ?").run(tplId);
    await h.db
      .prepare(
        `INSERT INTO form_fields (template_id, field_key, label, type, field_role, required, sort_order)
         VALUES (?, 'amt', 'ยอดเงิน', 'MONEY', 'AMOUNT', 0, 1)`,
      )
      .run(tplId);

    const node = async (order, uid, cond) => {
      const n = await h.db
        .prepare(
          `INSERT INTO flow_nodes (template_id, name, kind, mode, stage, sort_order, active, cond_json)
           VALUES (?,?,'APPROVE','SEQUENTIAL','FINAL',?,1,?) RETURNING id`,
        )
        .get(tplId, `ขั้น ${order}`, order, cond ? JSON.stringify(cond) : "");
      await h.db.prepare("INSERT INTO flow_node_members (node_id, source, user_id) VALUES (?,'USER',?)").run(n.id, uid);
    };
    await node(1, approver.id, null);
    await node(2, boss.id, [[{ field: "__budget_over", op: "EQ", value: "1" }]]);

    await budget.setDeptBudget(deptA, year, 1000, requester.id);

    const sid = `sess-budget-${process.pid}`;
    await h.db
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)")
      .run(sid, requester.id, new Date(Date.now() + 3600e3).toISOString());
    stubNext(sid);
    ({ submitRequestAction } = require("../.test-build/lib/actions.js"));
  });

  const draft = async (amount) => {
    const id = await h.makeRequest({ templateId: tplId, requesterId: requester.id, status: "DRAFT", step: 0, amount });
    await h.db.prepare("UPDATE requests SET data = ? WHERE id = ?").run(JSON.stringify({ amt: amount }), id);
    return id;
  };
  const submit = async (id) => {
    const form = new FormData();
    form.set("request_id", String(id));
    const res = await submitRequestAction({}, form);
    assert.ok(!res.error, `ส่งไม่ผ่าน: ${res.error}`);
  };
  const approvers = async (id) =>
    (await h.db.prepare("SELECT user_id FROM request_approvers WHERE request_id=? ORDER BY step_no").all(id)).map((r) => r.user_id);

  test("ไม่เกินงบ → ไม่มีขั้นผู้บริหาร · และบันทึกแผนกตอนยื่น", async () => {
    const id = await draft(600);
    await submit(id);
    assert.deepEqual(await approvers(id), [approver.id]);
    const row = await h.db.prepare("SELECT department_id FROM requests WHERE id=?").get(id);
    assert.equal(row.department_id, deptA);
  });

  test("ใบถัดไปที่ทำให้เกินงบ (นับยอดที่ยังรออนุมัติด้วย) → เพิ่มขั้นผู้บริหาร", async () => {
    const id = await draft(500); // 600 รออยู่ + 500 = 1,100 > 1,000
    await submit(id);
    assert.deepEqual(await approvers(id), [approver.id, boss.id]);
  });

  test("ผู้ยื่นย้ายแผนกทีหลัง → ยอดเก่ายังอยู่กับแผนกเดิม", async () => {
    await h.db.prepare("UPDATE users SET department_id = ? WHERE id = ?").run(deptB, requester.id);
    const u = await budget.deptBudgetUsage(deptA, year);
    assert.equal(u.reserved, 1100);
    assert.equal((await budget.deptBudgetUsage(deptB, year)).committed, 0);
    await h.db.prepare("UPDATE users SET department_id = ? WHERE id = ?").run(deptA, requester.id);
  });
});
