import { NextResponse } from "next/server";
import { mirrorReady, mirrorToOnebook } from "@/lib/onebook/mirror";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * ส่งเอกสาร OA ที่อนุมัติแล้วเข้า oa_documents ของ ONEBOOK — ให้ GitHub Actions เรียกต่อจากรอบซิงก์ OA ทุกชั่วโมง
 * ใช้ OA_SYNC_SECRET ตัวเดียวกับ /api/oa-export/sync: header `Authorization: Bearer <secret>`
 *
 *   ปกติ        ส่งเฉพาะใบที่เปลี่ยนใน 48 ชม. ล่าสุด (เผื่อรอบที่ตัวตั้งเวลาพลาดไปหลายรอบ)
 *   ?full=1     ส่งทุกใบ ใช้เติมย้อนหลัง — ถ้าตอบ done:false ให้เรียกซ้ำพร้อม &after=<next>
 */
async function run(req: Request) {
  const secret = (process.env.OA_SYNC_SECRET || "").trim();
  const url = new URL(req.url);
  const given = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  // ต่างจาก route ซิงก์ตรงที่ไม่มี secret = ปิด เพราะ route นี้เขียนเข้าระบบอื่น
  if (!secret || given !== secret) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  if (!mirrorReady()) {
    return NextResponse.json({ ok: false, error: "not_configured" }, { status: 400 });
  }
  try {
    const full = url.searchParams.get("full") === "1";
    const r = await mirrorToOnebook({ sinceHours: full ? null : 48, after: url.searchParams.get("after") });
    return NextResponse.json({ ok: true, full, ...r });
  } catch (e) {
    return NextResponse.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}

export async function POST(req: Request) { return run(req); }
