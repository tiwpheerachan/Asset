import "server-only";
import { db } from "../db";

/**
 * Mirror เอกสาร OA ที่ "อนุมัติแล้ว" (已通过) → ตาราง oa_documents ใน ONEBOOK (หน้า /oa ของ ONEBOOK)
 * แทนสคริปต์ scripts/oa-to-onebook.mjs ที่ต้องมีคนรันเองจากเครื่องที่มี .env
 *
 * ต้องรันบนเว็บ OA เพราะฐานข้อมูล OA (Cloud SQL) รับเฉพาะ IP ของ Render
 * เขียนตรงเข้า Supabase REST ของ ONEBOOK (ต่างจาก client.ts ที่ส่งเข้าคิวตรวจ) เพราะ oa_documents
 * เป็นแค่สำเนาไว้ดู ไม่ใช่เอกสารบัญชี — upsert ด้วย oa_key ซ้ำกี่รอบก็ได้ผลเท่าเดิม
 */

export function mirrorConfig() {
  return {
    url: (process.env.ONEBOOK_SUPABASE_URL || "").trim().replace(/\/+$/, ""),
    key: (process.env.ONEBOOK_SERVICE_KEY || "").trim(),
  };
}

export function mirrorReady(): boolean {
  const c = mirrorConfig();
  return Boolean(c.url && c.key);
}

const AMOUNT_RE = /amount|总额|金额|ยอด|รวม|total|合计/i;
const d10 = (v: unknown) => {
  const m = String(v ?? "").match(/(\d{4})[-/](\d{2})[-/](\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};
// เอาเฉพาะตัวเลขจำนวนแรก — ช่องที่มีหลายยอด ("12,232 / 305,338") ถ้าลบอักขระทิ้งหมดจะต่อกันเป็นยอดระดับ 10^100
// ยอดเกินล้านล้านถือว่าอ่านผิด เก็บเป็น null ดีกว่าส่งตัวเลขเพี้ยนเข้า ONEBOOK
const NUM_RE = /(?<![\d.])-?(?:\d{1,3}(?:,\d{3}(?!\d))+|\d+)(?:\.\d+)?/;
const MAX_AMOUNT = 1e12;
export function parseAmount(v: unknown): number | null {
  if (Array.isArray(v)) v = v[0];
  const m = typeof v === "number" ? [String(v)] : String(v ?? "").match(NUM_RE);
  const n = m ? Number(m[0].replace(/,/g, "")) : NaN;
  return Number.isFinite(n) && n !== 0 && Math.abs(n) < MAX_AMOUNT ? n : null;
}
const first = (f: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) { const v = f[k]; if (v != null && v !== "") return String(v); }
  return null;
};

type AiFinal = { total?: unknown; doc_no?: unknown; seller?: unknown };
type Doc = {
  serial?: string | null;
  form_name?: string | null;
  status?: string | null;
  fields?: Record<string, unknown>;
  flags?: { cancelled?: unknown };
  attachments?: { files?: { ai?: { final?: AiFinal | null } | null }[] };
};

export function mapRow(table_id: string, record_id: string, oa: Doc) {
  const f = oa.fields ?? {};
  const files = oa.attachments?.files ?? [];
  let aiSum = 0, aiFound = false;
  let aiDocNo: string | null = null, aiSeller: string | null = null;
  for (const file of files) {
    const fin = file?.ai?.final;
    if (!fin) continue;
    if (typeof fin.total === "number") { aiSum += fin.total; aiFound = true; }
    if (!aiDocNo && fin.doc_no) aiDocNo = String(fin.doc_no);
    if (!aiSeller && fin.seller) aiSeller = String(fin.seller);
  }
  let amountForm: number | null = null;
  for (const [k, v] of Object.entries(f)) {
    if (AMOUNT_RE.test(k)) { const n = parseAmount(v); if (n) { amountForm = n; break; } }
  }
  return {
    oa_key: record_id,
    serial: oa.serial ?? null,
    form_code: table_id,
    form_name: oa.form_name ?? null,
    status: oa.status ?? null,
    cancelled: oa.flags?.cancelled === true || oa.flags?.cancelled === "true",
    applicant: first(f, ["发起人", "ผู้ยื่น"]),
    department: first(f, ["发起人部门", "department&部门", "Application sector&申请部门"]),
    submit_date: d10(first(f, ["发起时间"])),
    finish_date: d10(first(f, ["完成时间"])),
    amount_form: amountForm,
    amount_ai: aiFound ? aiSum : null,
    files_count: files.length,
    ai_doc_no: aiDocNo,
    ai_seller: aiSeller,
  };
}

async function upsert(rows: ReturnType<typeof mapRow>[]): Promise<void> {
  const { url, key } = mirrorConfig();
  const res = await fetch(`${url}/rest/v1/oa_documents?on_conflict=oa_key`, {
    method: "POST",
    headers: {
      apikey: key,
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
    cache: "no-store",
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`ONEBOOK ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
}

export type MirrorResult = { matched: number; pushed: number; next: string | null; done: boolean };

const CHUNK = 500;

/**
 * sinceHours = ส่งเฉพาะใบที่ถูกเขียนใน OA ภายในกี่ชั่วโมงล่าสุด (synced_at เปลี่ยนทุกครั้งที่สถานะหรือข้อมูลเปลี่ยน)
 *              null = ทุกใบ ใช้ตอนเติมย้อนหลัง
 * after      = ทำต่อจาก record_id นี้ (ค่า next ของรอบก่อน) — รอบเต็มมีหลายหมื่นใบ เกินเวลาที่ route รอได้
 */
export async function mirrorToOnebook(opts: { sinceHours: number | null; after?: string | null; budgetMs?: number }): Promise<MirrorResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 200_000;
  const args: unknown[] = [opts.after ?? ""];
  let where = `fields->>'status' = '已通过' AND record_id > ?`;
  if (opts.sinceHours != null) {
    where += ` AND synced_at >= utc_now_text(?)`;
    args.push(`-${Math.max(1, Math.floor(opts.sinceHours))} hours`);
  }
  // ดึงแค่กุญแจก่อนแล้วค่อยดึง fields ทีละก้อน — ถ้าแบ่งหน้าด้วย LIMIT/OFFSET บนตารางเต็ม
  // Postgres ต้องแกะ JSONB ทุกแถวซ้ำทุกหน้า รอบเต็มหลายหมื่นใบจะช้าเกินเวลา
  const keys = await db
    .prepare(`SELECT table_id, record_id FROM feishu_records WHERE ${where} ORDER BY record_id`)
    .all<{ table_id: string; record_id: string }>(...args);

  let pushed = 0;
  for (let i = 0; i < keys.length; i += CHUNK) {
    if (i > 0 && Date.now() - started > budget) {
      return { matched: keys.length, pushed, next: keys[i - 1].record_id, done: false };
    }
    const part = keys.slice(i, i + CHUNK);
    const rows = await db
      .prepare(`SELECT table_id, record_id, fields FROM feishu_records WHERE record_id = ANY(?::text[]) AND table_id = ANY(?::text[])`)
      .all<{ table_id: string; record_id: string; fields: Doc | string }>(part.map((k) => k.record_id), [...new Set(part.map((k) => k.table_id))]);
    // oa_key ซ้ำในก้อนเดียวกัน Supabase จะปฏิเสธทั้งก้อน (ON CONFLICT แก้แถวเดิมสองครั้งไม่ได้)
    const byKey = new Map(rows.map((r) => [r.record_id, mapRow(r.table_id, r.record_id, typeof r.fields === "string" ? JSON.parse(r.fields) : r.fields)]));
    const out = [...byKey.values()];
    if (out.length) await upsert(out);
    pushed += out.length;
  }
  return { matched: keys.length, pushed, next: null, done: true };
}
