import "server-only";
import { db } from "./db";
import { listActiveUsers } from "./queries";
import { larkReady } from "./lark/config";
import { fetchLarkLeaders, resolveLarkIds } from "./lark/client";
import { planManagerSync, type ManagerSyncStats } from "./manager-sync";

/**
 * ดึงหัวหน้าจาก Lark/Feishu แล้วบันทึกลง users.manager_id
 * ใช้ทั้งปุ่ม "ดึงหัวหน้าจาก Lark" ในหน้าผู้ใช้ และตัวตั้งเวลาวันละครั้ง
 */

export type ManagerSyncResult =
  | { ok: true; at: string; stats: ManagerSyncStats; missingLeaders: string[]; noLeaderField: boolean }
  | { ok: false; at: string; error: string };

const META_KEY = "manager_sync_last";

export async function syncManagersFromLark(): Promise<ManagerSyncResult> {
  const at = new Date().toISOString();
  let result: ManagerSyncResult;
  try {
    if (!larkReady()) throw new Error("ยังไม่ได้ตั้งค่า LARK_APP_ID / LARK_APP_SECRET");

    // จับคู่บัญชี Lark ด้วยอีเมลให้คนที่ยังไม่เคยจับคู่ก่อน แล้วโหลดใหม่ให้ได้ open_id ล่าสุด
    await resolveLarkIds(await listActiveUsers());
    const users = await listActiveUsers();
    const openIds = users.map((u) => u.lark_user_id).filter(Boolean);
    const { leaders, fieldSeen } = await fetchLarkLeaders(openIds);

    const plan = planManagerSync(users, leaders);
    const save = db.prepare("UPDATE users SET manager_id = ?, manager_source = 'LARK' WHERE id = ? AND manager_source <> 'MANUAL'");
    for (const u of plan.updates) await save.run(u.manager_id, u.id);

    result = {
      ok: true, at, stats: plan.stats,
      missingLeaders: plan.missingLeaders.slice(0, 20),
      // ได้ข้อมูลผู้ใช้กลับมาแต่ไม่มีฟิลด์หัวหน้าเลยสักคน = แอปยังไม่ได้รับสิทธิ์อ่านข้อมูลหัวหน้า
      noLeaderField: leaders.size > 0 && !fieldSeen,
    };
  } catch (e) {
    result = { ok: false, at, error: (e as Error).message };
  }
  await db
    .prepare("INSERT INTO app_meta (key, value) VALUES (?,?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
    .run(META_KEY, JSON.stringify(result));
  return result;
}

export async function lastManagerSync(): Promise<ManagerSyncResult | null> {
  const row = await db.prepare("SELECT value FROM app_meta WHERE key = ?").get<{ value: string }>(META_KEY);
  if (!row?.value) return null;
  try { return JSON.parse(row.value) as ManagerSyncResult; } catch { return null; }
}

/**
 * ดึงซ้ำวันละครั้ง (ตรวจทุกชั่วโมงว่ารอบล่าสุดเกิน 24 ชม. หรือยัง — เครื่องหลับแล้วตื่นก็ยังทำงาน)
 * ปิดได้ด้วย MANAGER_SYNC_AUTO=false
 */
export function startManagerSyncScheduler() {
  const g = globalThis as { __managerSyncTimer?: NodeJS.Timeout };
  if (g.__managerSyncTimer || process.env.MANAGER_SYNC_AUTO === "false") return;

  const tick = async () => {
    try {
      if (!larkReady()) return;
      const last = await lastManagerSync();
      if (last && Date.now() - Date.parse(last.at) < 24 * 3600_000) return;
      const r = await syncManagersFromLark();
      console.log(
        r.ok
          ? `[manager-sync] เช็ก ${r.stats.checked} คน · เปลี่ยน ${r.stats.changed} · หัวหน้ายังไม่มีบัญชี ${r.stats.leaderMissing}`
          : `[manager-sync] ไม่สำเร็จ: ${r.error}`,
      );
    } catch (e) {
      console.error("[manager-sync] ตัวตั้งเวลาผิดพลาด", e);
    }
  };
  g.__managerSyncTimer = setInterval(tick, 3600_000);
  g.__managerSyncTimer.unref?.();
  setTimeout(tick, 120_000).unref?.();
}
