const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * อนุมัติหลายใบ — เรียก server action ตรง ๆ แล้วปลอมคุกกี้ (รูปแบบเดียวกับ commentaction.test)
 */
function stubNext(getSid) {
  const fake = (id, exports) => {
    require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
  };
  fake(require.resolve("next/headers"), {
    cookies: async () => ({ get: (k) => (k === "ia_session" ? { value: getSid() } : undefined) }),
  });
  fake(require.resolve("next/cache"), { revalidatePath: () => {}, revalidateTag: () => {} });
}

describe("อนุมัติหลายใบ", () => {
  let requester, a1, a2, admin, tpl, bulkApproveAction;
  let sid = "";

  const login = async (u) => {
    sid = `sess-${u.id}-${Date.now()}-${Math.random()}`;
    await h.db
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)")
      .run(sid, u.id, new Date(Date.now() + 3600e3).toISOString());
  };
  const status = async (id) =>
    (await h.db.prepare("SELECT status FROM requests WHERE id=?").get(id)).status;
  const send = (ids, comment = "") => {
    const f = new FormData();
    for (const id of ids) f.append("request_id", String(id));
    if (comment) f.set("comment", comment);
    return bulkApproveAction({}, f);
  };

  before(async () => {
    await h.wipe();
    const dept = await h.makeDept();
    requester = await h.makeUser({ name: "ผู้ยื่น", deptId: dept });
    a1 = await h.makeUser({ name: "ผู้อนุมัติ 1", deptId: dept });
    a2 = await h.makeUser({ name: "ผู้อนุมัติ 2", deptId: dept });
    admin = await h.makeUser({ name: "แอดมิน", role: "ADMIN", deptId: dept });
    tpl = await h.makeTemplate();
    stubNext(() => sid);
    ({ bulkApproveAction } = require("../.test-build/lib/actions.js"));
  });

  const oneStep = async (approver) => {
    const req = await h.makeRequest({ templateId: tpl, requesterId: requester.id });
    await h.addApprover({ requestId: req, step: 1, userId: approver.id });
    return req;
  };

  test("อนุมัติทุกใบที่ถึงคิวเรา", async () => {
    const r1 = await oneStep(a1);
    const r2 = await oneStep(a1);
    await login(a1);
    const res = await send([r1, r2], "ok ทั้งชุด");
    assert.match(res.ok ?? "", /2 ใบ/);
    assert.equal(await status(r1), "APPROVED");
    assert.equal(await status(r2), "APPROVED");
  });

  test("ใบที่ไม่ใช่คิวเราถูกข้าม ใบอื่นยังอนุมัติได้", async () => {
    const mine = await oneStep(a1);
    const other = await oneStep(a2);
    await login(a1);
    const res = await send([mine, other]);
    assert.match(res.ok ?? "", /1 ใบ/);
    assert.match(res.ok ?? "", /ไม่ผ่าน 1 ใบ/);
    assert.equal(await status(mine), "APPROVED");
    assert.equal(await status(other), "PENDING");
  });

  test("ผู้ดูแลระบบใช้อนุมัติแทนคนอื่นแบบเหมาไม่ได้", async () => {
    const r = await oneStep(a2);
    await login(admin);
    const res = await send([r], "เหตุผล");
    assert.ok(res.error);
    assert.equal(await status(r), "PENDING");
  });

  test("ไม่ได้เลือกอะไรเลย → error", async () => {
    await login(a1);
    const res = await send([]);
    assert.ok(res.error);
  });
});
