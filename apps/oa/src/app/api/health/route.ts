import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * จุดตรวจสุขภาพให้ Render — ตอบ 200 เมื่อเว็บและฐานข้อมูลใช้งานได้จริง
 *
 * ที่มา: เดิม Render ตรวจที่ /login ซึ่งเป็นหน้าคงที่ เปิดได้แม้ต่อฐานข้อมูลไม่ได้
 * deploy ที่ตั้ง DATABASE_URL ผิดจึงถูกปล่อยขึ้นใช้งานทั้งที่ทุกหน้าในระบบพัง
 * ตรงนี้ถามฐานข้อมูลหนึ่งคำสั่ง ถ้าไม่ตอบภายในเวลาที่กำหนด = ยังไม่พร้อม
 *
 * เปิดให้เรียกได้โดยไม่ต้องล็อกอิน (Render ล็อกอินไม่ได้) · ไม่คืนรายละเอียด error
 * เพราะข้อความจากฐานข้อมูลอาจมีชื่อโฮสต์หรือชื่อผู้ใช้ปนมา
 */
const TIMEOUT_MS = 5_000;

export async function GET() {
  const started = Date.now();
  try {
    await Promise.race([
      db.prepare("SELECT 1 AS ok").get(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS)),
    ]);
    return NextResponse.json(
      { ok: true, db: "ok", ms: Date.now() - started },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (e) {
    console.error("[health] ฐานข้อมูลไม่ตอบ", e);
    return NextResponse.json(
      { ok: false, db: "down" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
