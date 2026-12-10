/**
 * วางแผนอัปเดต "หัวหน้า" (users.manager_id) จากสายบังคับบัญชาใน Lark/Feishu
 *
 * แยกเป็นฟังก์ชันล้วน (ไม่แตะฐานข้อมูล/เครือข่าย) เพื่อทดสอบกติกาได้ตรง ๆ:
 *   - คนที่แอดมินตั้งหัวหน้าเอง (MANUAL) → ไม่ทับเด็ดขาด
 *   - คนที่ยังไม่ได้จับคู่บัญชี Lark หรือ Lark ไม่ส่งข้อมูลมา → ไม่แตะ (ไม่รู้ ≠ ไม่มีหัวหน้า)
 *   - Lark บอกว่าไม่มีหัวหน้า → ล้างเป็น null
 *   - หัวหน้าใน Lark ยังไม่มีบัญชีในระบบ (หรือปิดใช้งาน) → ล้างเป็น null และนับไว้ให้แอดมินเห็น
 *     (ปล่อยค่าเก่าค้างไว้อันตรายกว่า — เอกสารจะวิ่งไปหาหัวหน้าคนเก่า)
 */

export type SyncUser = {
  id: number;
  name?: string;
  active: number;
  lark_user_id: string;
  manager_id: number | null;
  manager_source?: string;
};

/** open_id → open_id ของหัวหน้า ('' = Lark บอกว่าไม่มีหัวหน้า) — ไม่มี key = Lark ไม่ส่งข้อมูลคนนี้มา */
export type LeaderMap = Map<string, string>;

export type ManagerUpdate = { id: number; manager_id: number | null };

export type ManagerSyncStats = {
  /** ผู้ใช้ที่ใช้งานอยู่ทั้งหมด */
  total: number;
  /** จับคู่บัญชี Lark แล้ว และ Lark ส่งข้อมูลกลับมา */
  checked: number;
  /** มีหัวหน้าใน Lark */
  withLeader: number;
  /** หัวหน้าใน Lark ยังไม่มีบัญชี (ที่ใช้งานอยู่) ในระบบ */
  leaderMissing: number;
  /** ข้ามเพราะแอดมินตั้งเอง */
  manual: number;
  /** ยังไม่ได้จับคู่บัญชี Lark */
  unlinked: number;
  /** ค่าที่เปลี่ยนจริงในรอบนี้ */
  changed: number;
};

export type ManagerPlan = { updates: ManagerUpdate[]; stats: ManagerSyncStats; missingLeaders: string[] };

export function planManagerSync(users: SyncUser[], leaders: LeaderMap): ManagerPlan {
  const active = users.filter((u) => u.active);
  const byOpenId = new Map<string, SyncUser>();
  for (const u of active) if (u.lark_user_id) byOpenId.set(u.lark_user_id, u);

  const stats: ManagerSyncStats = {
    total: active.length, checked: 0, withLeader: 0, leaderMissing: 0, manual: 0, unlinked: 0, changed: 0,
  };
  const updates: ManagerUpdate[] = [];
  const missingLeaders: string[] = [];

  for (const u of active) {
    if (u.manager_source === "MANUAL") { stats.manual += 1; continue; }
    if (!u.lark_user_id) { stats.unlinked += 1; continue; }
    if (!leaders.has(u.lark_user_id)) { stats.unlinked += 1; continue; }
    stats.checked += 1;

    const leaderOpenId = leaders.get(u.lark_user_id) ?? "";
    let target: number | null = null;
    if (leaderOpenId && leaderOpenId !== u.lark_user_id) {
      stats.withLeader += 1;
      const boss = byOpenId.get(leaderOpenId);
      if (boss && boss.id !== u.id) target = boss.id;
      else { stats.leaderMissing += 1; missingLeaders.push(u.name ?? String(u.id)); }
    }

    if (target !== u.manager_id || u.manager_source !== "LARK") {
      updates.push({ id: u.id, manager_id: target });
      if (target !== u.manager_id) stats.changed += 1;
    }
  }
  return { updates, stats, missingLeaders };
}

/* ==================== แผนก ==================== */

export type LocalDept = { id: number; name: string; active: number; lark_dept_id: string };

/** ผลการจับคู่แผนกจาก Lark/Feishu กับตาราง departments */
export type DeptMatch =
  | { ext: string; id: number; rename?: string; link: boolean; reactivate: boolean }
  | { ext: string; create: string };

const norm = (s: string) => s.trim().toLowerCase();

/**
 * จับคู่แผนกใน Lark/Feishu (open_department_id + ชื่อ) กับแผนกที่มีในระบบ
 *   1) ตรง lark_dept_id → ใช้ตัวนั้น (ถ้าเปลี่ยนชื่อใน Lark และชื่อใหม่ไม่ชนใคร → เปลี่ยนตาม)
 *   2) ชื่อตรงกัน (ไม่สนตัวพิมพ์) และยังไม่ผูกกับแผนกอื่นใน Lark → ผูก id ไว้ (แผนกที่แอดมินสร้างเองไว้ก่อน)
 *   3) ไม่เจอ → สร้างใหม่
 * แผนกที่ถูกปิดไว้แต่ยังมีคนอยู่ใน Lark จะถูกเปิดกลับ
 */
export function matchDepartments(existing: LocalDept[], wanted: Map<string, string>): DeptMatch[] {
  const byExt = new Map(existing.filter((d) => d.lark_dept_id).map((d) => [d.lark_dept_id, d]));
  const byName = new Map(existing.map((d) => [norm(d.name), d]));
  const taken = new Set<string>(existing.map((d) => norm(d.name)));
  const out: DeptMatch[] = [];
  for (const [ext, name] of wanted) {
    const hit = byExt.get(ext);
    if (hit) {
      const rename = norm(hit.name) !== norm(name) && !taken.has(norm(name)) ? name : undefined;
      if (rename) { taken.delete(norm(hit.name)); taken.add(norm(name)); }
      out.push({ ext, id: hit.id, rename, link: false, reactivate: !hit.active });
      continue;
    }
    const same = byName.get(norm(name));
    if (same && (!same.lark_dept_id || same.lark_dept_id === ext)) {
      out.push({ ext, id: same.id, link: true, reactivate: !same.active });
      continue;
    }
    // ชื่อชนกับแผนกที่ผูกกับ Lark ตัวอื่นอยู่แล้ว (ชื่อซ้ำคนละสาขา) → ต่อท้ายให้ไม่ซ้ำ
    let fresh = name;
    for (let n = 2; taken.has(norm(fresh)); n++) fresh = `${name} (${n})`;
    taken.add(norm(fresh));
    out.push({ ext, create: fresh });
  }
  return out;
}

export type DeptSyncUser = {
  id: number;
  active: number;
  lark_user_id: string;
  department_id: number | null;
  department_source?: string;
};

export type DeptSyncStats = {
  /** จับคู่บัญชีแล้ว และไดเรกทอรีส่งแผนกมา */
  checked: number;
  /** ข้ามเพราะแอดมินตั้งเอง */
  manual: number;
  /** อ่านชื่อแผนกไม่ได้ (ไม่มีสิทธิ์อ่านแผนกนั้น) — ไม่แตะค่าเดิม */
  unresolved: number;
  /** ค่าที่เปลี่ยนจริงในรอบนี้ */
  changed: number;
};

/**
 * วางแผนอัปเดต users.department_id — กติกาเดียวกับหัวหน้า
 *   MANUAL → ไม่ทับ · ไม่มีข้อมูล → ไม่แตะ · ไม่สังกัดแผนก ('') → null
 * deptOf: open_id → open_department_id · localOf: open_department_id → departments.id
 */
export function planDepartmentSync(
  users: DeptSyncUser[],
  deptOf: Map<string, string>,
  localOf: Map<string, number>,
): { updates: { id: number; department_id: number | null }[]; stats: DeptSyncStats } {
  const stats: DeptSyncStats = { checked: 0, manual: 0, unresolved: 0, changed: 0 };
  const updates: { id: number; department_id: number | null }[] = [];
  for (const u of users) {
    if (!u.active) continue;
    if (u.department_source === "MANUAL") { stats.manual += 1; continue; }
    if (!u.lark_user_id || !deptOf.has(u.lark_user_id)) continue;
    const ext = deptOf.get(u.lark_user_id) ?? "";
    let target: number | null = null;
    if (ext) {
      const local = localOf.get(ext);
      if (local === undefined) { stats.unresolved += 1; continue; }
      target = local;
    }
    stats.checked += 1;
    if (target !== u.department_id || u.department_source !== "LARK") {
      updates.push({ id: u.id, department_id: target });
      if (target !== u.department_id) stats.changed += 1;
    }
  }
  return { updates, stats };
}
