import "server-only";
import { db } from "../db";

/** รายการไฟล์ล่าสุดที่ AI (Gemini ในระบบ OA) อ่านแล้ว — ใช้ตรวจความถูกต้อง/เทียบกับ OA File Check */
export type AiCheckRow = {
  file_id: number; instance_code: string; file_name: string; ai_status: string; ai_error: string | null;
  ai: Record<string, unknown> | null;
  serial: string | null; form_name: string | null; status: string | null; form_amount: number | null;
};

export async function aiCheckRows(limit = 100): Promise<AiCheckRow[]> {
  return db
    .prepare(
      `SELECT f.id::int AS file_id, f.instance_code, f.name AS file_name, f.ai_status, f.ai_error, f.ai_final AS ai,
              d.fields->>'serial' AS serial, d.fields->>'form_name' AS form_name, d.fields->>'status' AS status,
              NULLIF(d.r_amount, 0)::float8 AS form_amount
         FROM oa_files f
         LEFT JOIN LATERAL (
           SELECT r.fields, r.r_amount FROM feishu_records r
            WHERE r.fields->'approval'->>'instance_code' = f.instance_code
               OR r.fields->'fields'->>'instance_code' = f.instance_code
            LIMIT 1
         ) d ON true
        WHERE f.ai_status IN ('done', 'error')
        ORDER BY f.id DESC
        LIMIT ?`,
    )
    .all<AiCheckRow>(limit);
}

export async function aiCheckCounts(): Promise<Record<string, number>> {
  const rows = await db.prepare(`SELECT ai_status AS s, COUNT(*)::int AS n FROM oa_files GROUP BY ai_status`).all<{ s: string; n: number }>();
  return Object.fromEntries(rows.map((r) => [r.s, r.n]));
}
