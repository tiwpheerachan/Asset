import "server-only";
import { db } from "../db";
import { getFile } from "../storage";
import { refreshDocFiles } from "./feishu-direct";

/**
 * ให้ AI (Gemini) อ่านไฟล์แนบของเอกสาร OA — ใบแจ้งหนี้/ใบเสร็จ/ใบเสนอราคา/สลิป
 * ผลใช้ในหน้าลงบัญชี หน้าเอกสาร OA และข้อมูลที่ส่งเข้า ONEBOOK (ผู้ขาย เลขที่ใบกำกับ ภาษี รายการ)
 *
 * prompt / schema / รุ่น ตรงกับ OA File Check (feishu-approval-to-base/ai_extract.py) → ผลแบบเดียวกับที่ฝ่ายบัญชีเห็นอยู่
 * ทุกรอบ (10 นาที): อ่านไฟล์ที่รอ ทีละไม่เกิน FILES_PER_RUN · Gemini ไม่ว่าง (429/503) = หยุดรอบนี้ รอบหน้าต่อ
 *
 * สถานะไฟล์ (oa_files.ai_status): pending → done | error · skip = ไม่ต้องอ่าน
 * ตั้งค่า: GEMINI_API_KEY · รุ่น GEMINI_MODEL (ค่าเริ่ม gemini-3.1-flash-lite) · ปิดได้ด้วย OA_AI_READ=false
 * โหมดทดลอง (ค่าเริ่ม): อ่านรวมแค่ TRIAL_FILES ไฟล์แล้วหยุด → ตรวจผลก่อน · ตั้ง OA_AI_READ_FULL=true = อ่านทุกไฟล์ที่รอ
 */

export const DEFAULT_MODEL = "gemini-3.1-flash-lite";
const FILES_PER_RUN = 20;
const CONCURRENCY = 2;
const MAX_INLINE_BYTES = 14 * 1024 * 1024; // base64 แล้วต้องไม่เกินขีด 20 MB ต่อคำขอ
const MAX_TRIES = 3;
export const TRIAL_FILES = 5;

export function fullMode(): boolean {
  return process.env.OA_AI_READ_FULL === "true";
}
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);

export function aiModel(): string {
  return (process.env.GEMINI_MODEL || "").trim() || DEFAULT_MODEL;
}

export function aiReadEnabled(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim()) && process.env.OA_AI_READ !== "false";
}

const NUM = { type: ["number", "null"] };
const STR = { type: ["string", "null"] };
export const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["doc_type", "doc_no", "doc_date", "seller", "seller_address", "buyer", "buyer_address", "currency",
    "subtotal", "tax", "total", "items_total_qty", "payment_terms", "reference_no", "items", "low_confidence", "notes"],
  properties: {
    doc_type: { type: "string" },
    doc_no: STR, doc_date: STR, seller: STR, seller_address: STR, buyer: STR, buyer_address: STR,
    currency: STR, subtotal: NUM, tax: NUM, total: NUM, items_total_qty: NUM,
    payment_terms: STR, reference_no: STR,
    items: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["no", "brand", "description", "sku", "qty", "unit", "unit_price", "amount"],
        properties: { no: STR, brand: STR, description: { type: "string" }, sku: STR, qty: NUM, unit: STR, unit_price: NUM, amount: NUM },
      },
    },
    low_confidence: { type: "array", items: { type: "string" } },
    notes: STR,
  },
} as const;

export const PROMPT = `This is an attachment from a purchase / payment approval (OA) at a Thai company that imports goods,
often from China. It may be a proforma invoice (PI), commercial invoice, delivery note (发货单), receipt,
bank slip or quotation, in English, Chinese or Thai.

Extract what is printed on the document:
- doc_type: what the document is, e.g. "Proforma Invoice", "Delivery Note 发货单", "Commercial Invoice", "Bank slip".
- Header fields exactly as printed (names and addresses in their original language). Dates as YYYY-MM-DD.
- Money and quantities as plain numbers without thousands separators. currency as an ISO code (CNY, USD, THB...).
- total: the grand total printed on the document. items_total_qty: the total quantity line if printed.
- items: every row of the goods table, in order, across all pages. Skip empty rows. Copy amounts as printed;
  do not recalculate or correct them, because the reviewer compares the printed numbers.
- Use null for anything not on the document. Do not guess.
- low_confidence: names of fields you could not read clearly (e.g. "doc_date", "items[2].qty").
- notes: anything a reviewer should know, such as handwriting, stamps over numbers, or a second document in the file.`;

/** JSON Schema → ชุดย่อย OpenAPI ที่ responseSchema ของ Gemini รับ (["x","null"] → nullable, ไม่มี additionalProperties) */
export function geminiSchema(node: unknown): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "additionalProperties") continue;
    if (k === "type" && Array.isArray(v)) {
      out.type = v.find((t) => t !== "null");
      if (v.includes("null")) out.nullable = true;
    } else if (k === "properties") {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([n, p]) => [n, geminiSchema(p)]));
    } else if (k === "items") {
      out[k] = geminiSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** ชนิดไฟล์ที่ส่งให้ Gemini อ่าน (null = ไม่อ่าน) */
export function readableMime(mime: string): string | null {
  const m = (mime || "").toLowerCase();
  if (/pdf/.test(m)) return "application/pdf";
  if (m === "image/jpg") return "image/jpeg";
  return IMAGE_TYPES.has(m) ? m : null;
}

export function buildRequest(mime: string, data: string) {
  return {
    contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data } }, { text: PROMPT }] }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: geminiSchema(SCHEMA),
      thinkingConfig: { thinkingLevel: "low" },
    },
  };
}

/**
 * ปีในวันที่เอกสาร — Flash-Lite อ่านปีไทยพลาดบ่อย (เทียบกับ OA File Check 18 ธ.ค. 69: วันที่ไม่ตรง ~19%)
 *  - พ.ศ. เต็ม 2569-10-05 → 2026-10-05
 *  - พ.ศ. ย่อ "69" อ่านเป็น 2069 → 2026 (เฉพาะเมื่อผลอยู่ในช่วงที่เป็นไปได้)
 *  - ปีที่ยังผิดปกติ (เก่ากว่า 5 ปี หรือเกินปีหน้า) เช่น 2016 แทน 2026 → ไม่เดา ติดธง low_confidence ให้คนตรวจ
 */
const PAST_YEARS = 5;
export function fixDocDate<T extends Record<string, unknown>>(r: T, now = Date.now()): T {
  const d = r?.doc_date;
  if (typeof d !== "string" || !/^\d{4}-/.test(d)) return r;
  const ref = new Date(now).getUTCFullYear();
  const ok = (y: number) => y >= ref - PAST_YEARS && y <= ref + 1;
  let y = Number(d.slice(0, 4));
  if (y >= 2500) y -= 543;
  else if (!ok(y) && ok(y - 43) && y >= 2050) y -= 43;
  const out = r as Record<string, unknown>;
  out.doc_date = `${y}${d.slice(4)}`;
  if (!ok(y)) {
    const low = Array.isArray(out.low_confidence) ? (out.low_confidence as unknown[]) : [];
    if (!low.includes("doc_date")) out.low_confidence = [...low, "doc_date"];
  }
  return r;
}
/** ชื่อเดิม — ใช้ในโค้ด/เทสต์ที่มีอยู่ */
export const gregorian = fixDocDate;

/** ผล AI ที่เก็บไว้ก่อนแก้ → แก้ปีครั้งเดียว แล้วอัปเดตไฟล์ในเอกสาร */
export async function fixStoredYearsOnce(now = Date.now()): Promise<number> {
  const flag = await db.prepare(`SELECT value FROM app_meta WHERE key = 'ai_doc_year_fix_v1'`).get<{ value: string }>();
  if (flag) return 0;
  const ref = new Date(now).getUTCFullYear();
  const rows = await db
    .prepare(
      `SELECT id::int AS id, instance_code, ai_final FROM oa_files
        WHERE ai_status = 'done' AND ai_final->>'doc_date' ~ '^[0-9]{4}-'
          AND (substr(ai_final->>'doc_date', 1, 4)::int < ? OR substr(ai_final->>'doc_date', 1, 4)::int > ?)`,
    )
    .all<{ id: number; instance_code: string; ai_final: Record<string, unknown> }>(ref - PAST_YEARS, ref + 1);
  const codes = new Set<string>();
  for (const r of rows) {
    await db.prepare(`UPDATE oa_files SET ai_final = ?::jsonb WHERE id = ?`).run(JSON.stringify(fixDocDate(r.ai_final, now)), r.id);
    codes.add(r.instance_code);
  }
  for (const c of codes) await refreshDocFiles(c).catch(() => {});
  await db.prepare(`INSERT INTO app_meta (key, value) VALUES ('ai_doc_year_fix_v1', ?) ON CONFLICT (key) DO NOTHING`).run(String(rows.length));
  return rows.length;
}

type GeminiResponse = {
  candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
};

export type ReadOutcome = { ok: true; final: Record<string, unknown> } | { ok: false; error: string; retry: boolean; busy?: boolean };

/** แกะคำตอบของ Gemini */
export function parseResponse(j: GeminiResponse): ReadOutcome {
  const c = j.candidates?.[0];
  if (!c) return { ok: false, error: `Gemini ไม่ตอบกลับ${j.promptFeedback?.blockReason ? ` (${j.promptFeedback.blockReason})` : ""}`, retry: false };
  if (String(c.finishReason ?? "").includes("MAX_TOKENS")) return { ok: false, error: "เอกสารยาวเกินกว่าที่อ่านได้ในครั้งเดียว", retry: false };
  const text = (c.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
  if (!text) return { ok: false, error: `Gemini อ่านไฟล์นี้ไม่ได้ (${c.finishReason || "ไม่มีคำตอบ"})`, retry: false };
  try {
    const final = JSON.parse(text);
    if (!final || typeof final !== "object" || Array.isArray(final)) throw new Error("not an object");
    return { ok: true, final: gregorian(final) };
  } catch {
    return { ok: false, error: "อ่านผลจาก AI ไม่ได้", retry: true };
  }
}

/** อ่านไฟล์หนึ่งไฟล์ */
export async function readOne(mime: string, buf: Buffer): Promise<ReadOutcome> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(aiModel())}:generateContent`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "x-goog-api-key": (process.env.GEMINI_API_KEY || "").trim(), "content-type": "application/json" },
      body: JSON.stringify(buildRequest(mime, buf.toString("base64"))),
      cache: "no-store",
      signal: AbortSignal.timeout(180_000),
    });
  } catch (e) {
    return { ok: false, error: `ติดต่อ Gemini ไม่ได้: ${(e as Error).message}`, retry: true, busy: true };
  }
  if (res.status === 429 || res.status >= 500) {
    return { ok: false, error: `Gemini ไม่ว่าง (${res.status})`, retry: true, busy: true };
  }
  if (!res.ok) {
    const t = (await res.text().catch(() => "")).slice(0, 200);
    // key ผิด/สิทธิ์ไม่พอ = ปัญหาทั้งระบบ ไม่ใช่ไฟล์ → โยน error ให้แจ้งเตือนแอดมิน
    if (res.status === 401 || res.status === 403) throw new Error(`Gemini ${res.status}: ${t}`);
    return { ok: false, error: `Gemini ${res.status}: ${t}`, retry: false };
  }
  return parseResponse((await res.json()) as GeminiResponse);
}

async function markError(id: number, error: string, retry: boolean): Promise<void> {
  await db
    .prepare(
      `UPDATE oa_files SET ai_error = ?, tries = tries + 1,
         ai_status = CASE WHEN ? AND tries + 1 < ? THEN 'pending' ELSE 'error' END WHERE id = ?`,
    )
    .run(error.slice(0, 300), retry, MAX_TRIES, id);
}

export type AiTickResult = { read: number; done: number; failed: number; skipped: number; busy: boolean; trialLeft: number | null; reused: number };

/**
 * ไฟล์เดียวกัน (sha256 เดียวกัน) แนบหลายที่/หลายใบ → ใช้ผลที่อ่านแล้ว ไม่ส่งให้ AI อ่านซ้ำ (แบบเดียวกับ OA File Check)
 * คืนรหัสเอกสารที่ได้ผลเพิ่ม เพื่ออัปเดตไฟล์ในเอกสาร
 */
export async function reuseDone(): Promise<string[]> {
  const rows = await db
    .prepare(
      `UPDATE oa_files p SET ai_status = 'done', ai_final = d.ai_final, ai_error = NULL
         FROM (SELECT DISTINCT ON (sha256) sha256, ai_final FROM oa_files
                WHERE ai_status = 'done' AND sha256 <> '' ORDER BY sha256, id) d
        WHERE p.ai_status = 'pending' AND p.sha256 = d.sha256
        RETURNING p.instance_code`,
    )
    .all<{ instance_code: string }>();
  // ไฟล์ที่ OA File Check เคยอ่านแล้ว (sha256 ตรงกัน) → ใช้ผลนั้น ไม่ต้องจ่ายค่าอ่านซ้ำ
  const legacy = await db
    .prepare(
      `UPDATE oa_files p SET ai_status = 'done', ai_final = l.final, ai_error = NULL
         FROM oa_legacy_ai l
        WHERE p.ai_status = 'pending' AND p.sha256 <> '' AND p.sha256 = l.sha256
        RETURNING p.instance_code`,
    )
    .all<{ instance_code: string }>();
  return [...new Set([...rows, ...legacy].map((r) => r.instance_code))];
}

/** หนึ่งรอบของงานอ่านไฟล์ */
export async function aiReadTick(limit = FILES_PER_RUN): Promise<AiTickResult> {
  const out: AiTickResult = { read: 0, done: 0, failed: 0, skipped: 0, busy: false, trialLeft: null, reused: 0 };
  await fixStoredYearsOnce();
  const reusedCodes = await reuseDone();
  out.reused = reusedCodes.length;
  if (!fullMode()) {
    // โหมดทดลอง: นับไฟล์ที่ AI อ่านไปแล้ว (สำเร็จ/ไม่สำเร็จ) ครบโควตา = หยุด
    const used = await db.prepare(`SELECT COUNT(*)::int AS n FROM oa_files WHERE ai_status IN ('done', 'error')`).get<{ n: number }>();
    out.trialLeft = Math.max(0, TRIAL_FILES - (used?.n ?? 0));
    limit = Math.min(limit, out.trialLeft);
    if (limit <= 0) return out;
  }
  const rows = await db
    .prepare(
      `SELECT id::int AS id, instance_code, mime, storage_name, sha256 FROM oa_files
        WHERE ai_status = 'pending' AND storage_name IS NOT NULL ORDER BY id DESC LIMIT ?`,
    )
    .all<{ id: number; instance_code: string; mime: string; storage_name: string; sha256: string }>(limit * 3)
    // ไฟล์ซ้ำในรอบเดียวกัน: อ่านแค่ไฟล์แรก ที่เหลือได้ผลจาก reuseDone รอบหน้า
    .then((all) => {
      const seen = new Set<string>();
      return all.filter((f) => !f.sha256 || (seen.has(f.sha256) ? false : (seen.add(f.sha256), true))).slice(0, limit);
    });
  const codes = new Set<string>(reusedCodes);
  let i = 0;
  const worker = async () => {
    while (i < rows.length && !out.busy) {
      const f = rows[i++];
      const mime = readableMime(f.mime);
      if (!mime) {
        await db.prepare(`UPDATE oa_files SET ai_status = 'skip' WHERE id = ?`).run(f.id);
        out.skipped++;
        continue;
      }
      const buf = await getFile(f.storage_name);
      if (!buf) { await markError(f.id, "ไม่พบไฟล์ในที่เก็บ", false); out.failed++; continue; }
      if (buf.length > MAX_INLINE_BYTES) {
        await db.prepare(`UPDATE oa_files SET ai_status = 'skip', ai_error = ? WHERE id = ?`).run("ไฟล์ใหญ่เกินกว่าที่ AI อ่านได้", f.id);
        out.skipped++;
        continue;
      }
      out.read++;
      const r = await readOne(mime, buf);
      if (r.ok) {
        await db.prepare(`UPDATE oa_files SET ai_status = 'done', ai_final = ?::jsonb, ai_error = NULL WHERE id = ?`).run(JSON.stringify(r.final), f.id);
        out.done++;
        codes.add(f.instance_code);
      } else if (r.busy) {
        out.busy = true; // ไม่นับเป็นครั้งที่พลาด — รอบหน้าลองใหม่
      } else {
        await markError(f.id, r.error, r.retry);
        out.failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  for (const code of codes) await refreshDocFiles(code).catch(() => {});
  return out;
}

/** ตัวตั้งเวลา: ทุก 10 นาที */
export function startAiReadScheduler() {
  const g = globalThis as { __aiReadTimer?: NodeJS.Timeout; __aiReadRunning?: boolean };
  if (g.__aiReadTimer) return;
  if (!aiReadEnabled()) {
    console.log(process.env.GEMINI_API_KEY ? "[ai-read] ปิดอยู่: OA_AI_READ=false" : "[ai-read] ปิดอยู่: ยังไม่ได้ตั้ง GEMINI_API_KEY");
    return;
  }
  const tick = async () => {
    if (g.__aiReadRunning) return;
    g.__aiReadRunning = true;
    const alert = await import("../system-alert");
    try {
      const r = await aiReadTick();
      await alert.reportOk("ai-read");
      if (r.read || r.skipped || r.reused) {
        console.log(`[ai-read] อ่าน ${r.read} · ได้ผล ${r.done} · ใช้ผลไฟล์ซ้ำ ${r.reused} ใบ · ไม่สำเร็จ ${r.failed} · ข้าม ${r.skipped}${r.busy ? " · Gemini ไม่ว่าง รอรอบหน้า" : ""}${r.trialLeft != null ? ` · โหมดทดลอง เหลือ ${Math.max(0, r.trialLeft - r.read)} ไฟล์` : ""}`);
      }
    } catch (e) {
      console.error("[ai-read] ผิดพลาด", e);
      await alert.reportFailure("ai-read", e).catch(() => {});
    } finally {
      g.__aiReadRunning = false;
    }
  };
  g.__aiReadTimer = setInterval(tick, 10 * 60_000);
  g.__aiReadTimer.unref?.();
  setTimeout(tick, 180_000).unref?.();
  console.log(`[ai-read] เริ่มตัวตั้งเวลา ทุก 10 นาที · รุ่น ${aiModel()}${fullMode() ? "" : ` · โหมดทดลอง อ่านแค่ ${TRIAL_FILES} ไฟล์ (เปิดเต็ม: OA_AI_READ_FULL=true)`}`);
}
