import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * ลิงก์ไฟล์แนบที่คนนอกระบบ OA (เช่น ฝ่ายบัญชีใน ONEBOOK) เปิดได้โดยไม่ต้องล็อกอิน OA
 * ลงลายเซ็น HMAC ด้วย API_KEY ของเว็บ + วันหมดอายุ → เดาหรือแก้ลิงก์เพื่อเปิดไฟล์อื่นไม่ได้
 */

const TTL_DAYS = 90;

function secret(): string {
  return (process.env.API_KEY || "").trim();
}

function sign(id: string, exp: number): string {
  return createHmac("sha256", secret()).update(`oa-file:${id}:${exp}`).digest("base64url");
}

/** id ไฟล์จากลิงก์ download ของเอกสาร OA ("/api/oa-files/f12", ".../files/345") */
export function fileIdOf(download: string): string | null {
  const m = String(download || "").match(/\/(?:api\/oa-files|files)\/(f?\d+)(?:[/?#]|$)/);
  return m ? m[1] : null;
}

/** ลิงก์เต็มที่เปิดได้จากนอกระบบ (ไม่มี API_KEY หรือ id = คืน "") */
export function signedFileUrl(download: string, now = Date.now()): string {
  const id = fileIdOf(download);
  if (!id || !secret()) return "";
  const exp = Math.floor(now / 1000) + TTL_DAYS * 86400;
  const base = (process.env.APP_BASE_URL || "").replace(/\/+$/, "");
  return `${base}/api/oa-files/${id}?exp=${exp}&sig=${sign(id, exp)}`;
}

export function verifyFileSig(id: string, exp: string | null, sig: string | null, now = Date.now()): boolean {
  if (!secret() || !exp || !sig || !/^\d+$/.test(exp)) return false;
  if (Number(exp) * 1000 < now) return false;
  const want = Buffer.from(sign(id, Number(exp)));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
