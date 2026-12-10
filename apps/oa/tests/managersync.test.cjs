const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");
const { planManagerSync, matchDepartments, planDepartmentSync } = require("../.test-build/lib/manager-sync.js");
const { primaryDept } = require("../.test-build/lib/lark/contact.js");

/** ผู้ใช้จำลองสำหรับฟังก์ชันล้วน */
const U = (id, open, extra = {}) => ({
  id, name: `u${id}`, active: 1, lark_user_id: open, manager_id: null, manager_source: "", ...extra,
});

describe("วางแผนดึงหัวหน้าจาก Lark (ฟังก์ชันล้วน)", () => {
  test("จับคู่หัวหน้าจาก open_id และตั้งที่มาเป็น LARK", () => {
    const users = [U(1, "ou_a"), U(2, "ou_b")];
    const plan = planManagerSync(users, new Map([["ou_a", "ou_b"], ["ou_b", ""]]));
    assert.deepEqual(plan.updates, [{ id: 1, manager_id: 2 }, { id: 2, manager_id: null }]);
    assert.equal(plan.stats.checked, 2);
    assert.equal(plan.stats.withLeader, 1);
    assert.equal(plan.stats.changed, 1); // คนที่ 2 ค่าเดิม null อยู่แล้ว แค่ติดป้าย LARK
  });

  test("ค่าที่แอดมินตั้งเอง (MANUAL) ต้องไม่ถูกทับ", () => {
    const users = [U(1, "ou_a", { manager_id: 3, manager_source: "MANUAL" }), U(2, "ou_b"), U(3, "ou_c")];
    const plan = planManagerSync(users, new Map([["ou_a", "ou_b"]]));
    assert.equal(plan.updates.find((u) => u.id === 1), undefined);
    assert.equal(plan.stats.manual, 1);
  });

  test("Lark ไม่ส่งข้อมูลคนนี้มา หรือยังไม่จับคู่บัญชี → ไม่แตะ (ไม่รู้ ≠ ไม่มีหัวหน้า)", () => {
    const users = [U(1, "ou_a", { manager_id: 2, manager_source: "LARK" }), U(2, "ou_b"), U(4, "", { manager_id: 2 })];
    const plan = planManagerSync(users, new Map([["ou_b", ""]]));
    assert.equal(plan.updates.find((u) => u.id === 1), undefined);
    assert.equal(plan.updates.find((u) => u.id === 4), undefined);
    assert.equal(plan.stats.unlinked, 2);
  });

  test("หัวหน้าใน Lark ยังไม่มีบัญชีในระบบ หรือปิดใช้งาน → ล้างค่าเก่าและนับไว้", () => {
    const users = [
      U(1, "ou_a", { manager_id: 9, manager_source: "LARK" }),
      U(2, "ou_b"),
      U(3, "ou_c", { active: 0 }),
    ];
    const plan = planManagerSync(users, new Map([["ou_a", "ou_zzz"], ["ou_b", "ou_c"]]));
    assert.deepEqual(plan.updates, [{ id: 1, manager_id: null }, { id: 2, manager_id: null }]);
    assert.equal(plan.stats.leaderMissing, 2);
    assert.deepEqual(plan.missingLeaders, ["u1", "u2"]);
  });

  test("ข้อมูลเดิมตรงกับ Lark แล้ว → ไม่มีอะไรต้องเขียน", () => {
    const users = [U(1, "ou_a", { manager_id: 2, manager_source: "LARK" }), U(2, "ou_b", { manager_source: "LARK" })];
    const plan = planManagerSync(users, new Map([["ou_a", "ou_b"], ["ou_b", ""]]));
    assert.deepEqual(plan.updates, []);
    assert.equal(plan.stats.changed, 0);
  });

  test("Lark ชี้หัวหน้าเป็นตัวเอง → ถือว่าไม่มีหัวหน้า", () => {
    const plan = planManagerSync([U(1, "ou_a", { manager_id: 5 })], new Map([["ou_a", "ou_a"]]));
    assert.deepEqual(plan.updates, [{ id: 1, manager_id: null }]);
  });
});

function stubNext(getSid) {
  const fake = (id, exports) => {
    require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
  };
  fake(require.resolve("next/headers"), {
    cookies: async () => ({ get: (k) => (k === "ia_session" ? { value: getSid() } : undefined) }),
  });
  fake(require.resolve("next/cache"), { revalidatePath: () => {}, revalidateTag: () => {} });
}

describe("วางแผนดึงแผนกจาก Lark (ฟังก์ชันล้วน)", () => {
  const D = (id, name, ext = "", active = 1) => ({ id, name, active, lark_dept_id: ext });
  const P = (id, open, dept = null, src = "") => ({ id, active: 1, lark_user_id: open, department_id: dept, department_source: src });

  test("แผนกหลัก: ใช้ตัวที่ติดธง primary ก่อน · ราก \"0\" = ไม่สังกัด", () => {
    assert.equal(primaryDept({ department_ids: ["od_a", "od_b"], orders: [{ department_id: "od_b", is_primary_dept: true }] }), "od_b");
    assert.equal(primaryDept({ department_ids: ["od_a", "od_b"] }), "od_a");
    assert.equal(primaryDept({ department_ids: ["0"] }), "");
    assert.equal(primaryDept({ department_ids: [] }), "");
  });

  test("จับคู่ด้วย id ก่อน แล้วชื่อ ไม่เจอค่อยสร้าง", () => {
    const m = matchDepartments(
      [D(1, "ขาย", "od_s"), D(2, "บัญชี"), D(3, "คลัง", "", 0)],
      new Map([["od_s", "ขาย"], ["od_f", "บัญชี "], ["od_w", "คลัง"], ["od_n", "การตลาด"]]),
    );
    assert.deepEqual(m, [
      { ext: "od_s", id: 1, rename: undefined, link: false, reactivate: false },
      { ext: "od_f", id: 2, link: true, reactivate: false },
      { ext: "od_w", id: 3, link: true, reactivate: true },   // ปิดไว้แต่ยังมีคน → เปิดกลับ
      { ext: "od_n", create: "การตลาด" },
    ]);
  });

  test("เปลี่ยนชื่อตาม Lark · ชื่อซ้ำกับแผนกที่ผูก Lark ตัวอื่น → ต่อท้ายเลข", () => {
    const m = matchDepartments(
      [D(1, "ขายเก่า", "od_s"), D(2, "ขาย", "od_x")],
      new Map([["od_s", "ขายใหม่"], ["od_y", "ขาย"]]),
    );
    assert.deepEqual(m[0], { ext: "od_s", id: 1, rename: "ขายใหม่", link: false, reactivate: false });
    assert.deepEqual(m[1], { ext: "od_y", create: "ขาย (2)" });
  });

  test("ตั้งแผนก: MANUAL ไม่ทับ · ไม่มีข้อมูลไม่แตะ · ไม่สังกัด → null · อ่านชื่อไม่ได้ → ไม่แตะ", () => {
    const users = [
      P(1, "ou_1"), P(2, "ou_2", 9, "MANUAL"), P(3, ""), P(4, "ou_4", 5, "LARK"), P(5, "ou_5", 7), P(6, "ou_6", 5, "LARK"),
    ];
    const deptOf = new Map([["ou_1", "od_a"], ["ou_2", "od_a"], ["ou_4", ""], ["ou_5", "od_zzz"], ["ou_6", "od_a"]]);
    const { updates, stats } = planDepartmentSync(users, deptOf, new Map([["od_a", 5]]));
    assert.deepEqual(updates, [{ id: 1, department_id: 5 }, { id: 4, department_id: null }]);
    assert.deepEqual(stats, { checked: 3, manual: 1, unresolved: 1, changed: 2 });
  });
});

describe("ตั้งหัวหน้าเองในหน้าผู้ใช้", () => {
  let admin, boss, staff, setUserManagerAction, setUserDepartmentAction;
  let sid = "";

  const call = async (fields, fn = setUserManagerAction) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, String(v));
    try {
      await fn(f);
    } catch (e) {
      // redirect() ของ Next โยน error ที่มีปลายทางอยู่ใน digest
      const m = String(e.digest ?? "").match(/;(\/[^;]*);/);
      if (m) return m[1];
      throw e;
    }
    return null;
  };
  const row = (id) => h.db.prepare("SELECT manager_id, manager_source FROM users WHERE id=?").get(id);

  before(async () => {
    await h.wipe();
    const dept = await h.makeDept();
    admin = await h.makeUser({ name: "แอดมิน", role: "ADMIN", deptId: dept });
    boss = await h.makeUser({ name: "หัวหน้า", deptId: dept });
    staff = await h.makeUser({ name: "พนักงาน", deptId: dept });
    sid = `sess-${admin.id}-${Date.now()}`;
    await h.db
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)")
      .run(sid, admin.id, new Date(Date.now() + 3600e3).toISOString());
    stubNext(() => sid);
    ({ setUserManagerAction, setUserDepartmentAction } = require("../.test-build/lib/actions.js"));
  });

  test("บันทึกแล้วล็อกเป็น MANUAL", async () => {
    const to = await call({ user_id: staff.id, manager_id: boss.id, mode: "manual" });
    assert.equal(to, `/admin/users/${staff.id}?ok=mgr`);
    assert.deepEqual(await row(staff.id), { manager_id: boss.id, manager_source: "MANUAL" });
  });

  test("ห้ามตั้งลูกน้องเป็นหัวหน้า (วงกลม)", async () => {
    const to = await call({ user_id: boss.id, manager_id: staff.id, mode: "manual" });
    assert.equal(to, `/admin/users/${boss.id}?err=mgrcycle`);
    assert.equal((await row(boss.id)).manager_id, null);
  });

  test("ห้ามตั้งตัวเอง หรือคนที่ปิดใช้งาน", async () => {
    assert.equal(await call({ user_id: staff.id, manager_id: staff.id, mode: "manual" }), `/admin/users/${staff.id}?err=mgrcycle`);
    const gone = await h.makeUser({ name: "ลาออก", active: 0 });
    assert.equal(await call({ user_id: staff.id, manager_id: gone.id, mode: "manual" }), `/admin/users/${staff.id}?err=mgr`);
    assert.equal((await row(staff.id)).manager_id, boss.id);
  });

  test("ล้างหัวหน้าได้ (ไม่มีหัวหน้า)", async () => {
    await call({ user_id: staff.id, manager_id: "", mode: "manual" });
    assert.deepEqual(await row(staff.id), { manager_id: null, manager_source: "MANUAL" });
  });

  test("กลับไปใช้ตาม Lark → ปลดล็อก (ไม่ได้ตั้ง Lark ก็ยังปลดได้)", async () => {
    const to = await call({ user_id: staff.id, mode: "lark" });
    assert.equal(to, `/admin/users/${staff.id}?ok=mgrunlock`);
    assert.equal((await row(staff.id)).manager_source, "");
  });

  test("ตั้งแผนกเอง → ล็อก MANUAL · แผนกที่ปิดใช้งานเลือกไม่ได้ · ปลดล็อกได้", async () => {
    const dRow = (id) => h.db.prepare("SELECT department_id, department_source FROM users WHERE id=?").get(id);
    const d2 = await h.makeDept();
    assert.equal(await call({ user_id: staff.id, department_id: d2, mode: "manual" }, setUserDepartmentAction), `/admin/users/${staff.id}?ok=dept`);
    assert.deepEqual(await dRow(staff.id), { department_id: d2, department_source: "MANUAL" });

    const closed = await h.makeDept();
    await h.db.prepare("UPDATE departments SET active = 0 WHERE id = ?").run(closed);
    assert.equal(await call({ user_id: staff.id, department_id: closed, mode: "manual" }, setUserDepartmentAction), `/admin/users/${staff.id}?err=dept`);
    assert.equal((await dRow(staff.id)).department_id, d2);

    assert.equal(await call({ user_id: staff.id, mode: "lark" }, setUserDepartmentAction), `/admin/users/${staff.id}?ok=deptunlock`);
    assert.deepEqual(await dRow(staff.id), { department_id: d2, department_source: "" });
  });

  test("ผู้ใช้ทั่วไปเรียกไม่ได้", async () => {
    const saved = sid;
    sid = `sess-${staff.id}-${Date.now()}`;
    await h.db
      .prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)")
      .run(sid, staff.id, new Date(Date.now() + 3600e3).toISOString());
    const to = await call({ user_id: boss.id, manager_id: staff.id, mode: "manual" });
    sid = saved;
    assert.equal(to, "/");
    assert.equal((await row(boss.id)).manager_id, null);
  });
});

describe("ดึงหัวหน้าผ่านแอป Feishu (จำลอง API)", () => {
  let staff, boss, other, admin;
  const realFetch = global.fetch;
  const env = { ...process.env };
  let calls = [];
  let withLeaderField = true;
  let withDeptField = true;
  const tag = Date.now().toString(36);
  const MGMT = `บริหาร-${tag}`;   // มีอยู่แล้วในระบบ (สร้างเอง) → ต้องผูกด้วยชื่อ ไม่สร้างซ้ำ
  const SALES = `ขาย-${tag}`;     // ยังไม่มี → ต้องสร้างใหม่
  let mgmtId;

  /** Feishu ปลอม: token → batch_get_id (อีเมล→open_id) → users/batch (หัวหน้า) */
  const fakeFeishu = (emails) => async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push(u.pathname);
    const json = (data) => ({ ok: true, json: async () => ({ code: 0, msg: "ok", ...data }) });
    if (u.pathname.endsWith("/tenant_access_token/internal")) return json({ tenant_access_token: "t", expire: 7200 });
    if (u.pathname.endsWith("/users/batch_get_id")) {
      const body = JSON.parse(init.body);
      return json({ data: { user_list: body.emails.filter((e) => emails[e]).map((e) => ({ email: e, user_id: emails[e] })) } });
    }
    if (u.pathname.endsWith("/users/batch")) {
      const leader = { ou_staff: "ou_boss", ou_boss: "", ou_other: "ou_nobody" };
      const dept = { ou_staff: ["od_sales"], ou_boss: ["od_mgmt"], ou_other: ["0"] };
      const items = u.searchParams.getAll("user_ids").map((id) => ({
        open_id: id,
        ...(withLeaderField ? { leader_user_id: leader[id] ?? "" } : {}),
        ...(withDeptField ? { department_ids: dept[id] ?? [] } : {}),
      }));
      return json({ data: { items } });
    }
    if (u.pathname.endsWith("/departments/batch")) {
      const names = { od_sales: SALES, od_mgmt: MGMT };
      const items = u.searchParams.getAll("department_ids").map((id) => ({ open_department_id: id, name: names[id] }));
      return json({ data: { items } });
    }
    throw new Error(`unexpected ${u.pathname}`);
  };

  before(async () => {
    await h.wipe();
    const dept = await h.makeDept();
    admin = await h.makeUser({ name: "แอดมิน", role: "ADMIN", deptId: dept });
    boss = await h.makeUser({ name: "หัวหน้า", deptId: dept });
    staff = await h.makeUser({ name: "พนักงาน", deptId: dept });
    other = await h.makeUser({ name: "คนอื่น", deptId: dept });
    mgmtId = await h.makeDept(MGMT);
    process.env.FEISHU_BASE_APP_ID = "cli_test";
    process.env.FEISHU_BASE_APP_SECRET = "secret";
    delete process.env.LARK_APP_ID;
    delete process.env.MANAGER_SYNC_SOURCE;
    global.fetch = fakeFeishu({ [staff.email]: "ou_staff", [boss.email]: "ou_boss", [other.email]: "ou_other" });
  });
  const { after } = require("node:test");
  after(() => { global.fetch = realFetch; process.env = env; });

  const run = () => require("../.test-build/lib/manager-sync-run.js");
  const mgr = async (id) => (await h.db.prepare("SELECT manager_id, manager_source FROM users WHERE id=?").get(id));

  test("เลือกแอป Feishu เป็นค่าเริ่มต้นเมื่อตั้ง FEISHU_BASE_* ไว้", () => {
    assert.equal(run().managerSyncSource(), "feishu");
    process.env.MANAGER_SYNC_SOURCE = "lark";
    assert.equal(run().managerSyncSource(), null); // ขอ lark แต่ไม่ได้ตั้ง LARK_* → ไม่มีแหล่ง
    delete process.env.MANAGER_SYNC_SOURCE;
  });

  test("ดึงแล้วตั้งหัวหน้าตามอีเมล และบันทึกผลรอบล่าสุด", async () => {
    const r = await run().syncManagersFromLark();
    assert.equal(r.ok, true, r.error);
    assert.equal(r.source, "feishu");
    assert.deepEqual(await mgr(staff.id), { manager_id: boss.id, manager_source: "LARK" });
    assert.deepEqual(await mgr(boss.id), { manager_id: null, manager_source: "LARK" });
    assert.equal((await mgr(other.id)).manager_id, null);
    assert.equal(r.stats.leaderMissing, 1);   // หัวหน้าของ "คนอื่น" ไม่มีบัญชีในระบบ
    // ทุกคนที่อีเมลไม่อยู่ในไดเรกทอรี (แอดมิน + ผู้ใช้จากเทสต์ก่อนหน้า — wipe ไม่ลบ users) ไม่ถูกแตะ
    const active = (await h.db.prepare("SELECT COUNT(*) AS n FROM users WHERE active=1").get()).n;
    assert.equal(r.stats.unlinked, Number(active) - 3);
    assert.equal(r.stats.checked, 3);
    // open_id ของแอปอ่านรายชื่อต้องไม่ถูกเขียนทับ lark_user_id (ของแอปแจ้งเตือน)
    assert.equal((await h.db.prepare("SELECT lark_user_id FROM users WHERE id=?").get(staff.id)).lark_user_id, "");
    const last = await run().lastManagerSync();
    assert.equal(last.ok, true);
    assert.ok(calls.some((p) => p.endsWith("/users/batch_get_id")));
  });

  test("แอปไม่มีสิทธิ์อ่านหัวหน้า → แจ้ง noLeaderField และไม่ล้างข้อมูลเดิม", async () => {
    withLeaderField = false;
    const r = await run().syncManagersFromLark();
    withLeaderField = true;
    assert.equal(r.ok, true);
    assert.equal(r.noLeaderField, true);
    assert.equal((await mgr(staff.id)).manager_id, boss.id);
  });

  const dep = async (id) => (await h.db.prepare("SELECT department_id, department_source FROM users WHERE id=?").get(id));

  test("ดึงแผนก: ผูกแผนกเดิมด้วยชื่อ · สร้างแผนกใหม่ · ไม่สังกัด → null", async () => {
    const r = await run().syncManagersFromLark();
    assert.equal(r.ok, true, r.error);
    assert.equal(r.dept.ok, true, r.dept.error);
    // (แผนกใหม่อาจถูกสร้างตั้งแต่รอบในเทสต์ก่อนหน้า — เช็กว่ามีอยู่ "ตัวเดียว" แทน)
    assert.equal(Number((await h.db.prepare("SELECT COUNT(*) AS n FROM departments WHERE name = ?").get(SALES)).n), 1);
    assert.deepEqual(await dep(boss.id), { department_id: mgmtId, department_source: "LARK" });
    const sales = await h.db.prepare("SELECT id, lark_dept_id FROM departments WHERE name = ?").get(SALES);
    assert.equal(sales.lark_dept_id, "od_sales");
    assert.deepEqual(await dep(staff.id), { department_id: sales.id, department_source: "LARK" });
    assert.deepEqual(await dep(other.id), { department_id: null, department_source: "LARK" });
    assert.equal((await h.db.prepare("SELECT lark_dept_id FROM departments WHERE id=?").get(mgmtId)).lark_dept_id, "od_mgmt");

    // รอบสองไม่สร้างซ้ำ ไม่เปลี่ยนอะไร
    const again = await run().syncManagersFromLark();
    assert.equal(again.dept.created, 0);
    assert.equal(again.dept.stats.changed, 0);
  });

  test("แผนกที่แอดมินตั้งเอง (MANUAL) ไม่ถูกทับ", async () => {
    await h.db.prepare("UPDATE users SET department_id = ?, department_source = 'MANUAL' WHERE id = ?").run(mgmtId, staff.id);
    const r = await run().syncManagersFromLark();
    assert.equal(r.dept.stats.manual >= 1, true);
    assert.deepEqual(await dep(staff.id), { department_id: mgmtId, department_source: "MANUAL" });
  });

  test("แอปไม่มีสิทธิ์อ่านแผนก → แจ้ง noDeptField และไม่ล้างแผนกเดิม", async () => {
    withDeptField = false;
    const r = await run().syncManagersFromLark();
    withDeptField = true;
    assert.equal(r.dept.noDeptField, true);
    assert.equal((await dep(boss.id)).department_id, mgmtId);
  });
});

describe("ล็อกอิน SSO ไม่ทับแผนกที่ดึงจาก Lark/ตั้งเอง", () => {
  const { provisionFromClaims } = require("../.test-build/lib/sso/provision.js");

  test("groups จากระบบกลางตั้งแผนกได้เฉพาะคนที่ยังไม่มีแหล่งอื่น", async () => {
    const fromSso = await h.makeDept(`SSO-${Date.now()}`);
    const fromLark = await h.makeDept();
    const name = (await h.db.prepare("SELECT name FROM departments WHERE id=?").get(fromSso)).name;
    const fresh = await h.makeUser({ name: "ยังไม่มีแหล่ง" });
    const locked = await h.makeUser({ name: "ดึงจาก Lark แล้ว", deptId: fromLark });
    await h.db.prepare("UPDATE users SET department_source='LARK' WHERE id=?").run(locked.id);

    for (const u of [fresh, locked]) {
      await provisionFromClaims({ sub: `sub-${u.id}`, email: u.email, name: u.name, groups: [name] });
    }
    const dept = async (id) => (await h.db.prepare("SELECT department_id FROM users WHERE id=?").get(id)).department_id;
    assert.equal(await dept(fresh.id), fromSso);
    assert.equal(await dept(locked.id), fromLark);
  });
});
