import "server-only";

/**
 * ส่งเอกสาร OA เข้า ONEBOOK ผ่าน endpoint เฉพาะของ ONEBOOK (ไม่ยิงฐานข้อมูล Supabase ตรง)
 *   POST {ONEBOOK_URL}/api/integrations/oa-import          header X-Sync-Key = ONEBOOK_SYNC_KEY
 *   POST {ONEBOOK_URL}/api/integrations/oa-import/cancel   ยกเลิก (ONEBOOK ตัดสินเองว่าซ่อนหรือแจ้งฝ่ายบัญชี)
 * ONEBOOK เข้าคิวรอตรวจ ฝ่ายบัญชีกดนำเข้าเป็นเอกสารจริงเอง → ไม่เสี่ยงลงบัญชีผิด
 */

export function onebookConfig() {
  return {
    url: (process.env.ONEBOOK_URL || "").trim().replace(/\/+$/, ""),
    key: (process.env.ONEBOOK_SYNC_KEY || "").trim(),
  };
}

export function onebookReady(): boolean {
  const c = onebookConfig();
  return Boolean(c.url && c.key);
}

async function call(path: string, body: unknown): Promise<Response> {
  const { url, key } = onebookConfig();
  return fetch(`${url}/api/integrations/${path}`, {
    method: "POST",
    headers: { "x-sync-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
}

async function fail(res: Response): Promise<never> {
  throw new Error(`ONEBOOK ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
}

export type ImportJob = {
  file_name: string;
  detected_kind?: string | null;
  confidence?: number | null;
  extracted: Record<string, unknown>;
};

/** ส่งเอกสารเข้าคิวนำเข้าของ ONEBOOK — คืน id ไว้อ้างอิง/ยกเลิก */
export async function postImportJob(job: ImportJob): Promise<string> {
  const res = await call("oa-import", { source: "oa", ...job });
  if (!res.ok) await fail(res);
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const first = Array.isArray(j) ? (j[0] as Record<string, unknown>) : j;
  const data = (first?.data ?? null) as Record<string, unknown> | null;
  return String(first?.id ?? first?.job_id ?? data?.id ?? "");
}

/** ยกเลิกเอกสารที่ส่งไปแล้ว (เอกสารใน OA ถูกยกเลิก/ถอน) */
export async function cancelImportJob(id: string, oaKey: string, reason: string): Promise<void> {
  const res = await call("oa-import/cancel", { id: id || null, oa_key: oaKey, reason });
  if (!res.ok) await fail(res);
}
