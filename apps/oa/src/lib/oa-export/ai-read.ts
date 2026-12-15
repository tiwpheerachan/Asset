import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { db } from "../db";
import { getFile } from "../storage";
import { refreshDocFiles } from "./feishu-direct";

/**
 * ให้ AI (Claude) อ่านไฟล์แนบของเอกสาร OA — ใบแจ้งหนี้/ใบเสร็จ/ใบเสนอราคา
 * ผลใช้ในหน้าลงบัญชี (เทียบยอดก่อนโพสต์เข้า ONEBOOK) และหน้าเอกสาร OA
 *
 * ใช้ Message Batches API (ถูกลงครึ่งหนึ่ง · ส่วนใหญ่เสร็จใน 1 ชม.) เพราะงานนี้ไม่ต้องรอผลทันที
 * ทุกรอบ: ถ้ามี batch ค้าง → ตรวจ ถ้าเสร็จแล้วเก็บผล · ถ้าไม่มี → ส่งไฟล์ที่รออ่านเป็น batch ใหม่
 *
 * สถานะไฟล์ (oa_files.ai_status): pending → queued (อยู่ใน batch) → done | error · skip = ไม่ต้องอ่าน
 * ตั้งค่า: ANTHROPIC_API_KEY · ปิดได้ด้วย OA_AI_READ=false
 */

export const AI_MODEL = "claude-opus-5-5";
const STATE_KEY = "oa_ai_batch";
const MAX_FILES_PER_BATCH = 100;
const MAX_BATCH_BYTES = 150 * 1024 * 1024; // base64 รวมต่อ batch (ขีดจำกัด API 256 MB)
const MAX_FILE_BYTES = 30 * 1024 * 1024; // ต่อไฟล์ (คำขอหนึ่งรับได้ 32 MB)
const BATCH_TIMEOUT_MS = 25 * 3600_000; // batch หมดอายุที่ 24 ชม.
const MAX_TRIES = 3;

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export function aiReadEnabled(): boolean {
  return Boolean(process.env.ANTHROPIC_API_KEY?.trim()) && process.env.OA_AI_READ !== "false";
}

/** รูปแบบผลที่ต้องการ — ตรงกับ AiFinal ที่หน้าลงบัญชี/หน้าเอกสารใช้อยู่ */
const str = { type: ["string", "null"] };
const num = { type: ["number", "null"] };
export const EXTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["doc_type", "doc_no", "doc_date", "seller", "buyer", "currency", "subtotal", "tax", "total", "payment_terms", "reference_no", "items", "low_confidence", "notes"],
  properties: {
    doc_type: { type: ["string", "null"], description: "invoice | tax_invoice | receipt | quotation | purchase_order | credit_note | debit_note | delivery_note | other" },
    doc_no: str,
    doc_date: { type: ["string", "null"], description: "YYYY-MM-DD (แปลง พ.ศ. เป็น ค.ศ.)" },
    seller: str,
    buyer: str,
    currency: { type: ["string", "null"], description: "ISO 4217 เช่น THB, USD, CNY" },
    subtotal: num,
    tax: num,
    total: num,
    payment_terms: str,
    reference_no: { type: ["string", "null"], description: "เลขอ้างอิงอื่น เช่น เลข PO" },
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["no", "description", "qty", "unit_price", "amount"],
        properties: { no: num, description: str, qty: num, unit_price: num, amount: num },
      },
    },
    low_confidence: { type: "array", items: { type: "string" }, description: "ชื่อช่องที่อ่านไม่ชัด/ไม่มั่นใจ" },
    notes: str,
  },
} as const;

const SYSTEM = `You extract data from a single business document attached to an internal approval request in a Thai company.
Documents may be in Thai, English or Chinese (or a mix), scanned or photographed.

Rules:
- Read only what is in the document. Use null for anything not present; never guess a value.
- Amounts are plain numbers (no commas or currency symbols). total = the final amount payable including tax.
- Dates as YYYY-MM-DD. Convert Thai Buddhist years (e.g. 2569) to Gregorian (2026).
- seller = the party issuing the document; buyer = the party it is addressed to.
- List every line item you can read. If the document has no line items, return an empty list.
- Put the name of every field you are unsure about (blurry, cut off, handwritten, conflicting) in low_confidence.
- If the file is not a financial document (e.g. a photo or a memo), set doc_type to "other", leave amounts null and describe it briefly in notes.`;

let client: Anthropic | null = null;
const api = () => (client ??= new Anthropic());

type FileRow = { id: number; instance_code: string; name: string; mime: string; storage_name: string; tries: number };

/** สร้างคำขอหนึ่งรายการสำหรับไฟล์หนึ่ง — คืน null ถ้าไฟล์ชนิดนี้อ่านไม่ได้ */
export function buildParams(mime: string, data: string): Anthropic.MessageCreateParamsNonStreaming | null {
  let block: Anthropic.ContentBlockParam;
  if (/pdf/i.test(mime)) {
    block = { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
  } else if (IMAGE_TYPES.has(mime.toLowerCase())) {
    block = { type: "image", source: { type: "base64", media_type: mime.toLowerCase() as "image/png", data } };
  } else {
    return null;
  }
  return {
    model: AI_MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    output_config: { effort: "medium", format: { type: "json_schema", schema: EXTRACT_SCHEMA as unknown as Record<string, unknown> } },
    messages: [{ role: "user", content: [block, { type: "text", text: "Extract the document data." }] }],
  };
}

/** แกะผลจากข้อความตอบ (structured output = JSON ล้วน) */
export function parseResult(message: Pick<Anthropic.Message, "content" | "stop_reason">): { ok: true; final: Record<string, unknown> } | { ok: false; error: string } {
  if (message.stop_reason === "refusal") return { ok: false, error: "AI ปฏิเสธการอ่านไฟล์นี้" };
  if (message.stop_reason === "max_tokens") return { ok: false, error: "ผลยาวเกินกำหนด" };
  const text = message.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
  try {
    const final = JSON.parse(text);
    if (!final || typeof final !== "object") throw new Error("not an object");
    return { ok: true, final };
  } catch {
    return { ok: false, error: "อ่านผลจาก AI ไม่ได้" };
  }
}

async function getState(): Promise<{ id: string; created_ms: number } | null> {
  const r = await db.prepare("SELECT value FROM app_meta WHERE key = ?").get<{ value: string }>(STATE_KEY);
  try { return r?.value ? JSON.parse(r.value) : null; } catch { return null; }
}
async function setState(v: { id: string; created_ms: number } | null): Promise<void> {
  await db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").run(STATE_KEY, JSON.stringify(v));
}

async function markError(id: number, error: string, retry: boolean): Promise<void> {
  await db
    .prepare(
      `UPDATE oa_files SET ai_error = ?, tries = tries + 1,
         ai_status = CASE WHEN ? AND tries + 1 < ? THEN 'pending' ELSE 'error' END WHERE id = ?`,
    )
    .run(error.slice(0, 300), retry, MAX_TRIES, id);
}

export type AiTickResult = { submitted: number; collected: number; done: number; failed: number; batch: string | null };

/** เก็บผลของ batch ที่เสร็จแล้ว */
async function collect(batchId: string): Promise<{ collected: number; done: number; failed: number; codes: Set<string> }> {
  let collected = 0, done = 0, failed = 0;
  const ids: number[] = [];
  for await (const r of await api().messages.batches.results(batchId)) {
    const id = Number(String(r.custom_id).replace(/^f/, ""));
    if (!id) continue;
    ids.push(id);
    collected++;
    if (r.result.type === "succeeded") {
      const p = parseResult(r.result.message);
      if (p.ok) {
        await db.prepare(`UPDATE oa_files SET ai_status = 'done', ai_final = ?::jsonb, ai_error = NULL WHERE id = ?`).run(JSON.stringify(p.final), id);
        done++;
      } else {
        await markError(id, p.error, false);
        failed++;
      }
    } else if (r.result.type === "errored") {
      const invalid = r.result.error.error.type === "invalid_request_error";
      await markError(id, `${r.result.error.error.type}: ${r.result.error.error.message}`, !invalid);
      failed++;
    } else {
      await markError(id, r.result.type, true); // canceled / expired → ส่งใหม่รอบหน้า
      failed++;
    }
  }
  const codes = new Set<string>();
  if (ids.length) {
    const rows = await db.prepare(`SELECT DISTINCT instance_code FROM oa_files WHERE id = ANY(?::bigint[])`).all<{ instance_code: string }>(ids);
    rows.forEach((x) => codes.add(x.instance_code));
  }
  return { collected, done, failed, codes };
}

/** ส่งไฟล์ที่รออ่านเป็น batch ใหม่ */
async function submit(): Promise<{ submitted: number; batch: string | null }> {
  const rows = await db
    .prepare(`SELECT id::int AS id, instance_code, name, mime, storage_name, tries FROM oa_files WHERE ai_status = 'pending' AND storage_name IS NOT NULL ORDER BY id LIMIT ?`)
    .all<FileRow>(MAX_FILES_PER_BATCH);
  const requests: Anthropic.Messages.BatchCreateParams.Request[] = [];
  const ids: number[] = [];
  let bytes = 0;
  for (const f of rows) {
    const buf = await getFile(f.storage_name);
    if (!buf) { await markError(f.id, "ไม่พบไฟล์ในที่เก็บ", false); continue; }
    if (buf.length > MAX_FILE_BYTES) {
      await db.prepare(`UPDATE oa_files SET ai_status = 'skip', ai_error = ? WHERE id = ?`).run("ไฟล์ใหญ่เกินกว่าที่ AI อ่านได้", f.id);
      continue;
    }
    const data = buf.toString("base64");
    const params = buildParams(f.mime, data);
    if (!params) {
      await db.prepare(`UPDATE oa_files SET ai_status = 'skip' WHERE id = ?`).run(f.id);
      continue;
    }
    if (bytes + data.length > MAX_BATCH_BYTES && requests.length) break;
    bytes += data.length;
    requests.push({ custom_id: `f${f.id}`, params });
    ids.push(f.id);
  }
  if (!requests.length) return { submitted: 0, batch: null };
  const batch = await api().messages.batches.create({ requests });
  await db.prepare(`UPDATE oa_files SET ai_status = 'queued' WHERE id = ANY(?::bigint[])`).run(ids);
  await setState({ id: batch.id, created_ms: Date.now() });
  return { submitted: requests.length, batch: batch.id };
}

/** หนึ่งรอบของงานอ่านไฟล์ */
export async function aiReadTick(): Promise<AiTickResult> {
  const out: AiTickResult = { submitted: 0, collected: 0, done: 0, failed: 0, batch: null };
  const state = await getState();
  if (state) {
    const b = await api().messages.batches.retrieve(state.id);
    if (b.processing_status !== "ended") {
      if (Date.now() - state.created_ms > BATCH_TIMEOUT_MS) await api().messages.batches.cancel(state.id).catch(() => {});
      out.batch = state.id;
      return out; // รอ batch เดิมจบก่อน (ผลที่ยกเลิกจะกลับมาเป็น canceled → ส่งใหม่)
    }
    const c = await collect(state.id);
    // ไฟล์ที่อยู่ใน batch แต่ไม่มีผลกลับมา → ส่งใหม่
    await db.prepare(`UPDATE oa_files SET ai_status = 'pending' WHERE ai_status = 'queued'`).run();
    await setState(null);
    Object.assign(out, { collected: c.collected, done: c.done, failed: c.failed });
    for (const code of c.codes) await refreshDocFiles(code).catch(() => {});
  }
  const s = await submit();
  out.submitted = s.submitted;
  out.batch = s.batch;
  return out;
}

/** ตัวตั้งเวลา: ทุก 10 นาที */
export function startAiReadScheduler() {
  const g = globalThis as { __aiReadTimer?: NodeJS.Timeout; __aiReadRunning?: boolean };
  if (g.__aiReadTimer) return;
  if (!aiReadEnabled()) {
    console.log("[ai-read] ปิดอยู่: ยังไม่ได้ตั้ง ANTHROPIC_API_KEY");
    return;
  }
  const tick = async () => {
    if (g.__aiReadRunning) return;
    g.__aiReadRunning = true;
    const alert = await import("../system-alert");
    try {
      const r = await aiReadTick();
      await alert.reportOk("ai-read");
      if (r.submitted || r.collected) {
        console.log(`[ai-read] ส่งอ่าน ${r.submitted} · ได้ผล ${r.done} · ไม่สำเร็จ ${r.failed}${r.batch ? ` · batch ${r.batch}` : ""}`);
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
  console.log("[ai-read] เริ่มตัวตั้งเวลา ทุก 10 นาที");
}
