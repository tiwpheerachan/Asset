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
