import "server-only";
import { db } from "../db";
import type { OaDoc } from "../oa-export/client";
import { onebookReady } from "../onebook/client";
import { cancelImportJob } from "../onebook/client";
import { aiTotalOf, formAmountOf, getConfig, markPosted } from "./store";

/**
 * ส่งเอกสาร OA ที่อนุมัติแล้วเข้า ONEBOOK อัตโนมัติ (คิวนำเข้า status "review" ให้ฝ่ายบัญชีตรวจแล้วกดนำเข้าใน ONEBOOK)
 *
 * เลือกเอกสารจากประวัติการเปลี่ยนแปลง (oa_change_log) ที่สถานะกลายเป็น "已通过" หลังเปิดใช้งาน
 * - ไล่ต่อจาก cursor (id ของ oa_change_log) → เอกสารเก่าก่อนเปิดใช้งานไม่ถูกส่ง (ส่งเองได้ในหน้าลงบัญชี)
 * - ใบที่โผล่มาครั้งแรกในสถานะอนุมัติแล้ว (kind "new") ส่งเฉพาะที่อนุมัติเสร็จหลังวันเปิดใช้งาน
 * - เฉพาะใบที่มียอดเงิน > 0 · ไม่ส่งใบที่ถูกยกเลิก · ไม่ส่งซ้ำ (มีแถว oa_accounting แล้ว = ข้าม)
 * - ฟอร์มที่ตั้งเป็น "ไม่ใช่งานบัญชี" ในหน้าลงบัญชี (ตั้งรายการไว้แล้วแต่ไม่มีฟอร์มนี้) = ข้าม
 *
 * ปิดอยู่จนกว่าจะตั้ง ONEBOOK_AUTO_POST=true — ใส่แค่ค่าเชื่อมต่อ = ทดลองกดส่งทีละใบจากหน้าลงบัญชีได้ แต่ยังไม่ส่งเอง
 */

const CURSOR_KEY = "onebook_auto_cursor";
const SINCE_KEY = "onebook_auto_since";
const PER_RUN = 50;
const APPROVED = "已通过";
/** สถานะที่แปลว่าเอกสารใช้ไม่ได้แล้ว → ถ้าส่ง ONEBOOK ไปแล้วต้องแจ้งยกเลิก */
export const VOIDED = ["已撤回", "已拒绝", "已撤销", "已删除", "已取消"];

export function autoPostEnabled(): boolean {
  return onebookReady() && process.env.ONEBOOK_AUTO_POST === "true";
}

async function metaGet(key: string): Promise<string | null> {
  const r = await db.prepare("SELECT value FROM app_meta WHERE key = ?").get<{ value: string }>(key);
  return r?.value ?? null;
}
async function metaSet(key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").run(key, value);
}

/** "2026-12-16 09:30" / "2026/12/16" / "20261216" → "20261216" (ไม่รู้ = "") */
export function dayOf(v: unknown): string {
  const d = String(v ?? "").replace(/\D/g, "");
  return d.length >= 8 ? d.slice(0, 8) : "";
}

/** ยอดที่จะส่ง: ช่องยอดเงินที่ตั้งไว้ของฟอร์ม (ตัวเดียวกับ dashboard) → ช่องที่ชื่อสื่อถึงยอดเงิน → ยอดที่ AI อ่านจากไฟล์ */
export function amountFor(oa: OaDoc, mapped?: number | null): number | null {
  if (mapped != null && Number(mapped) > 0) return Number(mapped);
  const a = formAmountOf(oa) ?? aiTotalOf(oa);
  return a != null && a > 0 ? a : null;
}

export type AutoPostResult = { checked: number; posted: number; skipped: number; cancelled: number; errors: string[]; started: boolean };

export async function autoPostApproved(): Promise<AutoPostResult> {
  const r: AutoPostResult = { checked: 0, posted: 0, skipped: 0, cancelled: 0, errors: [], started: false };
  if (!autoPostEnabled()) return r;

  // ครั้งแรก: เริ่มนับจากตอนนี้ — ไม่ย้อนไปส่งเอกสารเก่า
  let cursor = await metaGet(CURSOR_KEY);
  if (cursor === null) {
    const m = await db.prepare("SELECT COALESCE(MAX(id), 0)::bigint AS id FROM oa_change_log").get<{ id: number }>();
    await metaSet(CURSOR_KEY, String(m?.id ?? 0));
    await metaSet(SINCE_KEY, new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10).replace(/-/g, ""));
    r.started = true;
    return r;
  }
  const since = (await metaGet(SINCE_KEY)) ?? "";
  const cfg = await getConfig();
  const configured = cfg.accounting.length + cfg.asset.length > 0;

  const rows = await db
    .prepare(
      `SELECT id::bigint AS id, oa_key, table_id, kind, new_val FROM oa_change_log
        WHERE id > ? AND kind IN ('status', 'new') AND new_val = ANY(?)
        ORDER BY id LIMIT ?`,
    )
    .all<{ id: number; oa_key: string; table_id: string; kind: string; new_val: string }>(Number(cursor), [APPROVED, ...VOIDED], PER_RUN);

  for (const row of rows) {
    r.checked++;
    try {
      const done = await db.prepare("SELECT status, onebook_ref FROM oa_accounting WHERE oa_key = ?").get<{ status: string; onebook_ref: string }>(row.oa_key);
      if (row.new_val !== APPROVED) {
        // เอกสารถูกถอน/ปฏิเสธหลังส่ง ONEBOOK แล้ว → แจ้ง ONEBOOK ยกเลิก (ถ้านำเข้าไปแล้ว ONEBOOK แจ้งฝ่ายบัญชีเอง)
        if (done?.status === "posted") {
          await cancelImportJob(done.onebook_ref, row.oa_key, `เอกสาร OA สถานะเปลี่ยนเป็น ${row.new_val}`);
          await db
            .prepare("UPDATE oa_accounting SET status = 'reversed', note = ?, updated_at = utc_now_text() WHERE oa_key = ?")
            .run(`ยกเลิกอัตโนมัติ: OA ${row.new_val}`, row.oa_key);
          r.cancelled++;
        }
        await metaSet(CURSOR_KEY, String(row.id));
        continue;
      }
      const doc = await db
        .prepare("SELECT fields, r_amount::float8 AS r_amount FROM feishu_records WHERE record_id = ? AND table_id = ?")
        .get<{ fields: OaDoc; r_amount: number | null }>(row.oa_key, row.table_id);
      const oa = doc?.fields;
      const fields = (oa?.fields ?? {}) as Record<string, unknown>;
      const skip =
        !oa ||
        (done && done.status !== "new") ||
        oa.status !== APPROVED ||
        Boolean(oa.flags?.cancelled) ||
        (configured && !cfg.accounting.includes(row.table_id) && !cfg.asset.includes(row.table_id)) ||
        (row.kind === "new" && (!since || dayOf(fields["完成时间"]) < since));
      const amount = oa ? amountFor(oa, doc?.r_amount) : null;
      if (skip || amount == null) {
        r.skipped++;
      } else {
        await markPosted(row.oa_key, row.table_id, amount, "auto");
        r.posted++;
      }
      await metaSet(CURSOR_KEY, String(row.id));
    } catch (e) {
      // ส่งไม่สำเร็จ: ไม่ขยับ cursor ผ่านใบนี้ — รอบหน้าลองใหม่
      r.errors.push(`${row.oa_key}: ${(e as Error).message}`);
      break;
    }
  }
  return r;
}

/** ตัวตั้งเวลา: ทุก 10 นาที */
export function startOnebookAutoPostScheduler() {
  const g = globalThis as { __onebookAutoTimer?: NodeJS.Timeout; __onebookAutoRunning?: boolean };
  if (g.__onebookAutoTimer) return;
  if (!autoPostEnabled()) {
    console.log(onebookReady() ? "[onebook] ส่งอัตโนมัติปิดอยู่ (ยังไม่ได้ตั้ง ONEBOOK_AUTO_POST=true) — กดส่งทีละใบจากหน้าลงบัญชีได้" : "[onebook] ส่งอัตโนมัติปิดอยู่: ยังไม่ได้ตั้ง ONEBOOK_URL / ONEBOOK_SYNC_KEY");
    return;
  }
  const tick = async () => {
    if (g.__onebookAutoRunning) return;
    g.__onebookAutoRunning = true;
    const alert = await import("../system-alert");
    try {
      const r = await autoPostApproved();
      if (r.started) console.log("[onebook] เริ่มส่งอัตโนมัติ: เอกสารที่อนุมัติหลังจากนี้จะเข้าคิว ONEBOOK");
      else if (r.checked) console.log(`[onebook] ตรวจ ${r.checked} · ส่งเข้า ONEBOOK ${r.posted} · ยกเลิก ${r.cancelled} · ข้าม ${r.skipped}` + (r.errors.length ? ` · error: ${r.errors[0]}` : ""));
      if (r.errors.length) await alert.reportFailure("onebook", r.errors.join(" | "));
      else await alert.reportOk("onebook");
    } catch (e) {
      console.error("[onebook] ผิดพลาด", e);
      await alert.reportFailure("onebook", e).catch(() => {});
    } finally {
      g.__onebookAutoRunning = false;
    }
  };
  g.__onebookAutoTimer = setInterval(tick, 10 * 60_000);
  g.__onebookAutoTimer.unref?.();
  setTimeout(tick, 120_000).unref?.();
  console.log("[onebook] เริ่มตัวตั้งเวลา ส่งเอกสารที่อนุมัติแล้วทุก 10 นาที");
}
