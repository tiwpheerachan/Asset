import "server-only";
import { db } from "../db";
import { feishuCall, feishuReady } from "../lark/feishu-core";
import { getApprovalInstance } from "../lark/approval";

/**
 * อัปเดตสถานะอนุมัติ "ทันที" จาก event ของ Feishu Approval (approval_instance)
 * โดยไม่ต้องรอรอบดึงจาก OA File Check (Export API)
 *
 * - หาเอกสารจาก instance_code → ถามสถานะล่าสุดจาก Feishu → แก้เฉพาะช่องสถานะ/ขั้น/วันที่เสร็จ
 * - เก็บสิ่งที่แก้ไว้ใน fields.live เพื่อให้รอบดึงจาก Export API ที่ "เก่ากว่า" ไม่ทับย้อนกลับ
 *   (ดู upsertOne ใน sync.ts) — พอ Export API มีข้อมูลที่ใหม่กว่า ก็ใช้ของ Export API ตามเดิม
 */

export const ZH_STATUS: Record<string, string> = {
  APPROVED: "已通过",
  REJECTED: "已拒绝",
  CANCELED: "已撤回",
  DELETED: "已删除",
  PENDING: "审批中",
};
const DONE = new Set(["APPROVED", "REJECTED", "CANCELED", "DELETED"]);

/** epoch ms → "YYYY-MM-DD HH:mm:ss" เวลาไทย (รูปแบบเดียวกับ Export API) */
export function thTime(ms: number): string {
  return new Date(ms + 7 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
}

type Task = { node_name?: string; status?: string; user_id?: string };
type Instance = { status?: string; end_time?: string; task_list?: Task[] };

export type LiveResult = { matched: boolean; oaKey?: string; status?: string; reason?: string };

export async function applyLiveApproval(ev: { instanceCode: string; status: string }): Promise<LiveResult> {
  const row = await db
    .prepare(
      `SELECT record_id, fields->>'status' AS status FROM feishu_records
        WHERE fields->'fields'->>'instance_code' = ? LIMIT 1`,
    )
    .get<{ record_id: string; status: string | null }>(ev.instanceCode);
  // ยังไม่มีในเครื่อง (เอกสารใหม่) → ปล่อยให้รอบดึงปกติเอาเข้ามาพร้อมฟิลด์/ไฟล์แนบครบ
  if (!row) return { matched: false, reason: "not_synced_yet" };

  // ถามสถานะจริงล่าสุดจาก Feishu (event อาจมาไม่เรียงลำดับ) — ถ้าถามไม่ได้ใช้ค่าจาก event
  let inst: Instance | null = null;
  if (feishuReady()) {
    try { inst = (await getApprovalInstance(ev.instanceCode)) as Instance; } catch { inst = null; }
  }
  const lark = String(inst?.status || ev.status || "").toUpperCase();
  const zh = ZH_STATUS[lark];
  if (!zh) return { matched: true, oaKey: row.record_id, reason: `unknown_status:${lark}` };

  // ไม่มีรายละเอียดจาก API และ event บอก "รอ" ทั้งที่ในเครื่องจบแล้ว → event เก่ามาช้า ไม่ย้อนสถานะ
  if (!inst && lark === "PENDING" && row.status && row.status !== ZH_STATUS.PENDING) {
    return { matched: true, oaKey: row.record_id, reason: "stale_event" };
  }

  const patch: Record<string, string> = { 申请状态: zh };
  if (DONE.has(lark)) {
    patch["当前处理人"] = "";
    patch["审批节点"] = "";
    const end = Number(inst?.end_time);
    if (Number.isFinite(end) && end > 0) patch["完成时间"] = thTime(end);
  } else if (inst?.task_list) {
    const pending = inst.task_list.filter((t) => String(t.status).toUpperCase() === "PENDING");
    patch["审批节点"] = [...new Set(pending.map((t) => t.node_name).filter(Boolean))].join(", ");
    patch["当前处理人"] = await namesOf(pending.map((t) => t.user_id).filter(Boolean) as string[]);
  }

  const now = Date.now();
  const live = { status: zh, lark, ms: now, at: thTime(now), patch };
  await db
    .prepare(
      `UPDATE feishu_records
          SET fields = jsonb_set(
                jsonb_set(fields, '{status}', to_jsonb(?::text)),
                '{fields}', COALESCE(fields->'fields', '{}'::jsonb) || ?::jsonb
              ) || jsonb_build_object('live', ?::jsonb),
              modified_time = GREATEST(modified_time, ?),
              synced_at = utc_now_text()
        WHERE record_id = ?`,
    )
    .run(zh, JSON.stringify(patch), JSON.stringify(live), now, row.record_id);

  return { matched: true, oaKey: row.record_id, status: zh };
}

/** user_id → ชื่อ จากตาราง oa_people (cache ที่มีอยู่แล้ว) — ไม่เจอก็ข้ามไป */
export async function namesOf(ids: string[]): Promise<string> {
  if (!ids.length) return "";
  const rows = await db
    .prepare(`SELECT user_id, name FROM oa_people WHERE user_id = ANY(?::text[])`)
    .all<{ user_id: string; name: string | null }>(ids);
  const m = new Map(rows.map((r) => [r.user_id, r.name ?? ""]));
  return ids.map((id) => m.get(id)).filter(Boolean).join(", ");
}

/**
 * สมัครรับ event ของทุกฟอร์มที่ซิงก์อยู่ (Feishu ส่ง approval_instance เฉพาะฟอร์มที่ subscribe ไว้)
 * เรียกซ้ำได้ — ฟอร์มที่สมัครไว้แล้วจะได้ ok เหมือนกัน
 */
export async function subscribeAllForms(): Promise<{ form: string; approval_code: string; ok: boolean; msg: string }[]> {
  if (!feishuReady()) throw new Error("ยังไม่ได้ตั้ง FEISHU_BASE_APP_ID / FEISHU_BASE_APP_SECRET");
  const forms = await db
    .prepare(
      `SELECT DISTINCT ON (r.table_id) r.table_id, t.name, r.fields->'fields'->>'approval_code' AS code
         FROM feishu_records r JOIN feishu_tables t ON t.table_id = r.table_id
        WHERE t.app_token = 'oa-export' AND COALESCE(r.fields->'fields'->>'approval_code', '') <> ''
        ORDER BY r.table_id, r.modified_time DESC`,
    )
    .all<{ table_id: string; name: string; code: string }>();
  const out: { form: string; approval_code: string; ok: boolean; msg: string }[] = [];
  for (const f of forms) {
    try {
      await feishuCall(`/open-apis/approval/v4/approvals/${encodeURIComponent(f.code)}/subscribe`, { method: "POST" });
      out.push({ form: f.name, approval_code: f.code, ok: true, msg: "subscribed" });
    } catch (e) {
      const msg = (e as Error).message;
      // 1390007 = สมัครไว้แล้ว
      out.push({ form: f.name, approval_code: f.code, ok: /1390007|already/i.test(msg), msg });
    }
  }
  return out;
}
