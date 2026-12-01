import { NextResponse } from "next/server";
import { subscribeAllForms } from "@/lib/oa-export/live";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * สมัครรับ event อนุมัติ (approval_instance) ของทุกฟอร์มที่ซิงก์อยู่ — รันครั้งเดียวหลังตั้งค่า
 * และรันซ้ำเมื่อมีฟอร์มใหม่ · ป้องกันด้วย OA_SYNC_SECRET (บังคับต้องตั้ง)
 *
 *   curl -fsS -X POST "https://<host>/api/oa-export/subscribe" -H "Authorization: Bearer <secret>"
 */
export async function POST(req: Request) {
  const secret = (process.env.OA_SYNC_SECRET || "").trim();
  const given = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!secret || given !== secret) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const results = await subscribeAllForms();
    return NextResponse.json({ ok: results.every((r) => r.ok), results });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
