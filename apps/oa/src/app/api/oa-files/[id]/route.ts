import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { oaExportConfig } from "@/lib/oa-export/client";
import { db } from "@/lib/db";
import { getFile, getLegacyFile, legacyStorageEnabled } from "@/lib/storage";
import { verifyFileSig } from "@/lib/onebook/file-link";

export const dynamic = "force-dynamic";

/**
 * Proxy เปิดไฟล์แนบจาก OA Export API — แนบ Bearer token ฝั่งเซิร์ฟเวอร์
 * ให้เว็บ OA เปิด/ดาวน์โหลดไฟล์ (PDF/รูป/Excel) ได้โดยไม่เปิดเผย token
 * เฉพาะผู้ใช้ที่ล็อกอิน (แอดมิน) หรือลิงก์ที่ลงลายเซ็นแล้ว (ส่งไป ONEBOOK · onebook/file-link.ts)
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const sp = new URL(req.url).searchParams;
  if (!verifyFileSig(String(id), sp.get("exp"), sp.get("sig"))) {
    const user = await requireUser();
    if (user.role !== "ADMIN") return new NextResponse("forbidden", { status: 403 });
  }
  const forceDownload0 = new URL(req.url).searchParams.get("dl") === "1";
  // "f<id>" = ไฟล์ที่ดึงตรงจาก Feishu เก็บในที่เก็บของเราเอง (R2/S3) — ดู oa-export/feishu-direct.ts
  if (/^f\d+$/.test(String(id))) return serveOwn(Number(String(id).slice(1)), forceDownload0);
  const fileId = String(id).replace(/[^0-9]/g, "");
  if (!fileId) return new NextResponse("bad id", { status: 400 });
  const forceDownload = new URL(req.url).searchParams.get("dl") === "1";

  // ไฟล์ของเอกสารเดิม: เปิดตรงจาก R2 ก่อน · ไม่มีในตาราง/ยังไม่เปิดใช้/อ่านไม่ได้ → ขอผ่าน OA File Check เหมือนเดิม
  if (legacyStorageEnabled()) {
    const own = await serveLegacy(Number(fileId), forceDownload);
    if (own) return own;
  }

  const { base, key } = oaExportConfig();
  const upstream = await fetch(`${base}/api/export/v1/files/${fileId}`, {
    headers: { authorization: `Bearer ${key}` },
    cache: "no-store",
  });
  if (!upstream.ok || !upstream.body) {
    return new NextResponse("ไม่พบไฟล์", { status: upstream.status || 404 });
  }

  const headers = new Headers();
  const ct = upstream.headers.get("content-type");
  const cl = upstream.headers.get("content-length");
  const cd = upstream.headers.get("content-disposition") || "";
  if (ct) headers.set("content-type", ct);
  if (cl) headers.set("content-length", cl);
  // แยกชื่อไฟล์จาก header ต้นทาง แล้วบังคับ "inline" เพื่อให้พรีวิวใน iframe/img ได้
  // (ต้นทางส่ง attachment มาเสมอ ทำให้เบราว์เซอร์บังคับดาวน์โหลด → iframe ว่าง)
  const fnStar = cd.match(/filename\*=(?:utf-8''|UTF-8'')?([^;]+)/i)?.[1];
  const fnPlain = cd.match(/filename="?([^";]+)"?/i)?.[1];
  const fnPart = fnStar ? `filename*=utf-8''${fnStar}` : fnPlain ? `filename="${fnPlain}"` : "";
  headers.set("content-disposition", `${forceDownload ? "attachment" : "inline"}${fnPart ? "; " + fnPart : ""}`);
  // อนุญาตให้ฝังในหน้าเดียวกัน (พรีวิวข้างๆ)
  headers.set("content-security-policy", "frame-ancestors 'self'");
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "private, max-age=300");
  return new NextResponse(upstream.body, { status: 200, headers });
}

async function serveOwn(id: number, forceDownload: boolean): Promise<NextResponse> {
  const row = await db
    .prepare(`SELECT name, mime, storage_name FROM oa_files WHERE id = ?`)
    .get<{ name: string; mime: string; storage_name: string | null }>(id);
  if (!row?.storage_name) return new NextResponse("ไม่พบไฟล์", { status: 404 });
  const buf = await getFile(row.storage_name);
  if (!buf) return new NextResponse("ไม่พบไฟล์", { status: 404 });
  const headers = new Headers();
  headers.set("content-type", row.mime || "application/octet-stream");
  headers.set("content-length", String(buf.length));
  headers.set("content-disposition", `${forceDownload ? "attachment" : "inline"}; filename*=utf-8''${encodeURIComponent(row.name)}`);
  headers.set("content-security-policy", "frame-ancestors 'self'");
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "private, max-age=300");
  return new NextResponse(new Uint8Array(buf), { status: 200, headers });
}

async function serveLegacy(id: number, forceDownload: boolean): Promise<NextResponse | null> {
  const row = await db
    .prepare(`SELECT name, mime, object_key FROM oa_legacy_files WHERE id = ?`)
    .get<{ name: string; mime: string; object_key: string }>(id);
  if (!row) return null;
  const buf = await getLegacyFile(row.object_key);
  if (!buf) return null;
  const headers = new Headers();
  headers.set("content-type", row.mime || "application/octet-stream");
  headers.set("content-length", String(buf.length));
  headers.set("content-disposition", `${forceDownload ? "attachment" : "inline"}; filename*=utf-8''${encodeURIComponent(row.name)}`);
  headers.set("content-security-policy", "frame-ancestors 'self'");
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "private, max-age=300");
  headers.set("x-oa-file-source", "r2");
  return new NextResponse(new Uint8Array(buf), { status: 200, headers });
}
