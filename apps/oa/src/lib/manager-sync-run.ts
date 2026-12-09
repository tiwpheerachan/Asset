import "server-only";
import { db } from "./db";
import { listActiveUsers } from "./queries";
import { larkReady } from "./lark/config";
import { larkCall } from "./lark/client";
import { feishuCall, feishuReady } from "./lark/feishu-core";
import { leadersOf, openIdsByEmail, type ApiCall } from "./lark/contact";
import { planManagerSync, type ManagerSyncStats } from "./manager-sync";

/**
 * ดึงหัวหน้าจาก Lark/Feishu แล้วบันทึกลง users.manager_id
 * ใช้ทั้งปุ่ม "ดึงหัวหน้าจาก Lark" ในหน้าผู้ใช้ และตัวตั้งเวลาวันละครั้ง
 *
 * อ่านรายชื่อผ่านแอปไหน (MANAGER_SYNC_SOURCE):
 *   feishu = แอป OA Base Reader (FEISHU_BASE_*) ที่ใช้ดึงเอกสาร OA อยู่แล้ว — ค่าเริ่มต้นถ้าตั้งไว้
 *   lark   = แอปแจ้งเตือน (LARK_*)
 * ทั้งสองแบบต้องให้แอดมิน Lark/Feishu เปิดสิทธิ์อ่านข้อมูลพนักงาน (อีเมล + หัวหน้า) ให้แอปนั้น
 */

export type DirectorySource = "feishu" | "lark";

export function managerSyncSource(): DirectorySource | null {
  const want = (process.env.MANAGER_SYNC_SOURCE || "").trim().toLowerCase();
  if (want === "lark") return larkReady() ? "lark" : null;
  if (want === "feishu") return feishuReady() ? "feishu" : null;
  if (feishuReady()) return "feishu";
  if (larkReady()) return "lark";
  return null;
}

export const SOURCE_LABEL: Record<DirectorySource, string> = {
  feishu: "Feishu (แอป OA Base Reader)",
  lark: "Lark (แอปแจ้งเตือน)",
};

export type ManagerSyncResult =
  | {
      ok: true; at: string; source: DirectorySource; stats: ManagerSyncStats;
      missingLeaders: string[]; noLeaderField: boolean;
    }
  | { ok: false; at: string; error: string };

const META_KEY = "manager_sync_last";

export async function syncManagersFromLark(): Promise<ManagerSyncResult> {
  const at = new Date().toISOString();
  let result: ManagerSyncResult;
  try {
    const source = managerSyncSource();
    if (!source) {
      throw new Error("ยังไม่ได้เชื่อม Lark/Feishu — ตั้ง FEISHU_BASE_APP_ID/SECRET หรือ LARK_APP_ID/SECRET");
    }
    const call: ApiCall = source === "feishu" ? feishuCall : larkCall;

    // จับคู่ด้วยอีเมลทุกรอบ ด้วย open_id ของแอปที่ใช้อ่าน (open_id ข้ามแอปกันไม่ได้)
    const all = await listActiveUsers();
    const byEmail = await openIdsByEmail(call, all.map((u) => u.email));
    const users = all.map((u) => ({ ...u, lark_user_id: byEmail.get(u.email.trim().toLowerCase()) ?? "" }));
    const openIds = users.map((u) => u.lark_user_id).filter(Boolean);
    const { leaders, fieldSeen } = await fetchLeadersSafe(call, openIds);

    // ได้รายชื่อกลับมาแต่ไม่มีฟิลด์หัวหน้าเลยสักคน = แอปยังไม่ได้รับสิทธิ์อ่านข้อมูลหัวหน้า
    // ห้ามตีความว่า "ทุกคนไม่มีหัวหน้า" ไม่งั้นจะล้างหัวหน้าทั้งบริษัททิ้ง
    const noLeaderField = leaders.size > 0 && !fieldSeen;
    const plan = planManagerSync(users, noLeaderField ? new Map() : leaders);
    const save = db.prepare("UPDATE users SET manager_id = ?, manager_source = 'LARK' WHERE id = ? AND manager_source <> 'MANUAL'");
    for (const u of plan.updates) await save.run(u.manager_id, u.id);

    result = {
      ok: true, at, source, stats: plan.stats,
      missingLeaders: plan.missingLeaders.slice(0, 20),
      noLeaderField,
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
      if (!managerSyncSource()) return;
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

async function fetchLeadersSafe(call: ApiCall, openIds: string[]) {
  if (openIds.length === 0) return { leaders: new Map<string, string>(), fieldSeen: false };
  return leadersOf(call, openIds);
}
