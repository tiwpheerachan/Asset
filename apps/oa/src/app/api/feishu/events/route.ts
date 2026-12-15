import { NextResponse } from "next/server";
import { readVerified } from "@/lib/lark/verify";
import { parseApprovalEvent } from "@/lib/lark/approval";
import { applyLiveApproval } from "@/lib/oa-export/live";
import { feishuDirectEnabled, syncOneInstance } from "@/lib/oa-export/feishu-direct";

export const dynamic = "force-dynamic";

/**
 * รับ event จากแอป Feishu "OA Base Reader" (feishu.cn) — ตั้งใน Developer Console ของแอปนั้น:
 *   Event Subscription → Request URL = https://<host>/api/feishu/events
 *   เพิ่ม event: 审批实例状态变更 (approval_instance)
 * แยกจาก /api/lark/callback เพราะเป็นคนละแอป ใช้ token/encrypt key คนละชุด
 * (env: FEISHU_BASE_VERIFICATION_TOKEN / FEISHU_BASE_ENCRYPT_KEY)
 */
export async function POST(req: Request) {
  const raw = await req.text();
  const result = readVerified(req.headers, raw, {
    verificationToken: process.env.FEISHU_BASE_VERIFICATION_TOKEN?.trim() ?? "",
    encryptKey: process.env.FEISHU_BASE_ENCRYPT_KEY?.trim() ?? "",
  });
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: 401 });
  const body = result.body;

  if (body.type === "url_verification" && typeof body.challenge === "string") {
    return NextResponse.json({ challenge: body.challenge });
  }

  const ev = parseApprovalEvent(body);
  if (ev) {
    // ตอบ 200 เสมอ — ถ้าตอบ error Feishu จะยิงซ้ำไม่หยุด · รอบดึงชั่วโมงถัดไปจะเก็บตกให้
    if (feishuDirectEnabled()) {
      // อ่านใบนั้นจาก Feishu ใหม่ทั้งใบ (ได้ทั้งใบใหม่และใบเดิม) — ทำเบื้องหลัง ตอบ Feishu ทันที
      void syncOneInstance(ev.instanceCode)
        .then((r) => console.log(`[oa-live] ${ev.instanceCode} ${ev.status} → ${r}`))
        .catch((e) => console.log(`[oa-live] ${ev.instanceCode} ${ev.status} → error: ${(e as Error).message}`));
    } else {
      const r = await applyLiveApproval(ev).catch((e) => ({ matched: false, reason: (e as Error).message }));
      console.log(`[oa-live] ${ev.instanceCode} ${ev.status} →`, r);
    }
  }
  return NextResponse.json({ ok: true });
}
