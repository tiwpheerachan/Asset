import "server-only";
import { db } from "../db";
import { feishuCall, feishuReady } from "../lark/feishu-core";
import { applyLiveApproval, namesOf, thTime, ZH_STATUS } from "./live";

/**
 * ดึงเอกสาร OA จาก Feishu Approval โดยตรง (ไม่ผ่าน OA File Check)
 *
 * ทำงานคู่กับรอบดึงจาก Export API ในช่วงเปลี่ยนผ่าน:
 * - เอกสารใหม่ที่ยังไม่มีในเครื่อง → ดึงรายละเอียดจาก Feishu แล้วเก็บเป็น record_id "fs:<instance_code>"
 *   (ไม่มีไฟล์แนบ/ผล AI/ผลตรวจ reviewer — สามอย่างนี้มีเฉพาะใน Export API)
 * - เอกสารที่ยังรออนุมัติ → ถามสถานะล่าสุดจาก Feishu (กันกรณี event หาย)
 * - พอ Export API ส่งเอกสารใบเดียวกันมา sync.ts จะย้ายแถว fs: ไปใช้ oa_key จริง ไม่เกิดเอกสารซ้ำ
 *
 * ฟอร์มที่ดึง = ทุกฟอร์มที่มี approval_code อยู่ในเครื่องแล้ว (เหมือน subscribeAllForms)
 * ปิดได้ด้วย FEISHU_DIRECT_SYNC=false
 */

const CURSOR_KEY = "feishu_direct_cursor";
const FIRST_LOOKBACK_MS = 3 * 24 * 3600_000; // รอบแรก: ย้อนหลัง 3 วัน
const OVERLAP_MS = 3600_000; // ทับช่วงเดิม 1 ชม. กันเอกสารที่ Feishu บันทึกช้า
const PENDING_REFRESH = 150; // ถามสถานะเอกสารที่ค้างอนุมัติได้กี่ใบต่อรอบ

export const DIRECT_PREFIX = "fs:";

export function feishuDirectEnabled(): boolean {
  return feishuReady() && process.env.FEISHU_DIRECT_SYNC !== "false";
}

/* ---------- แปลงข้อมูลจาก Feishu → รูปแบบเดียวกับ Export API (ฟังก์ชันล้วน เทสต์ได้) ---------- */

export type FeishuWidget = { id?: string; name?: string; type?: string; value?: unknown; ext?: unknown };
export type FeishuTask = { node_name?: string; status?: string; user_id?: string; open_id?: string };
export type FeishuInstance = {
  approval_code?: string;
  approval_name?: string;
  instance_code?: string;
  serial_number?: string;
  status?: string;
  start_time?: string;
  end_time?: string;
  user_id?: string;
  department_id?: string;
  form?: string;
  task_list?: FeishuTask[];
};

const DONE = new Set(["APPROVED", "REJECTED", "CANCELED", "DELETED"]);

/** ค่าของช่องในฟอร์ม → ข้อความ (Export API เก็บทุกช่องเป็นข้อความ) */
export function widgetText(w: FeishuWidget): string {
  const v = w.value;
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    // ตารางรายการ (fieldList) = แถวละ array ของช่องย่อย → เก็บเป็น JSON ให้ค้นได้
    if (v.some((x) => Array.isArray(x))) return JSON.stringify(v);
    return v.map((x) => (typeof x === "object" && x ? (x as { name?: string; text?: string }).name ?? (x as { text?: string }).text ?? JSON.stringify(x) : String(x))).join(", ");
  }
  if (typeof v === "object") {
    const o = v as { text?: string; name?: string; start?: string; end?: string };
    if (o.start || o.end) return [o.start, o.end].filter(Boolean).join(" ~ ");
    return o.text ?? o.name ?? JSON.stringify(v);
  }
  return String(v);
}

export function parseForm(form: string | undefined): FeishuWidget[] {
  if (!form) return [];
  try {
    const arr = JSON.parse(form);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export type DirectDoc = {
  oa_key: string;
  form_code: string;
  form_name: string;
  serial: string;
  status: string;
  updated_at: string;
  fields: Record<string, string>;
  attachments: { files: never[] };
  source: "feishu-direct";
};

/**
 * แปลง instance จาก Feishu เป็นเอกสารรูปแบบเดียวกับ Export API
 * ชื่อช่องระบบ (发起人/发起时间/…) ตรงกับที่ trigger feishu_records_scalars ใช้คำนวณคอลัมน์ r_*
 */
export function instanceToDoc(
  inst: FeishuInstance,
  ctx: { formCode: string; formName: string; applicant?: string; dept?: string; pendingNames?: string },
): DirectDoc {
  const code = inst.instance_code ?? "";
  const lark = String(inst.status ?? "").toUpperCase();
  const status = ZH_STATUS[lark] ?? lark;
  const start = Number(inst.start_time) || 0;
  const end = Number(inst.end_time) || 0;

  const fields: Record<string, string> = {};
  for (const w of parseForm(inst.form)) {
    const key = (w.name ?? "").trim() || w.id || "";
    if (!key) continue;
    // ไฟล์แนบ/รูป: Feishu ให้ลิงก์ชั่วคราว ไม่เก็บ — เก็บแค่จำนวนไว้ก่อน
    if (/attachment|image/i.test(w.type ?? "")) {
      const n = Array.isArray(w.value) ? w.value.length : w.value ? 1 : 0;
      fields[key] = n ? `${n} file(s)` : "";
      continue;
    }
    fields[key] = widgetText(w);
  }

  const pending = (inst.task_list ?? []).filter((t) => String(t.status).toUpperCase() === "PENDING");
  Object.assign(fields, {
    instance_code: code,
    approval_code: inst.approval_code ?? "",
    申请编号: inst.serial_number ?? "",
    申请状态: status,
    发起人: ctx.applicant ?? "",
    发起人部门: ctx.dept ?? "",
    发起时间: start ? thTime(start) : "",
    完成时间: DONE.has(lark) && end ? thTime(end) : "",
    审批节点: DONE.has(lark) ? "" : [...new Set(pending.map((t) => t.node_name).filter(Boolean))].join(", "),
    当前处理人: DONE.has(lark) ? "" : ctx.pendingNames ?? "",
  });

  return {
    oa_key: DIRECT_PREFIX + code,
    form_code: ctx.formCode,
    form_name: ctx.formName || inst.approval_name || "",
    serial: inst.serial_number ?? "",
    status,
    updated_at: thTime(Math.max(start, end)),
    fields,
    attachments: { files: [] },
    source: "feishu-direct",
  };
}

/* ---------- เรียก Feishu ---------- */

/** instance_code ทั้งหมดของฟอร์ม ที่ "เริ่ม" ในช่วงเวลา (Feishu กรองตามเวลาเริ่มเท่านั้น) */
async function listInstanceCodes(approvalCode: string, startMs: number, endMs: number): Promise<string[]> {
  const out: string[] = [];
  let pageToken = "";
  for (let guard = 0; guard < 100; guard++) {
    const q: Record<string, string> = {
      approval_code: approvalCode,
      start_time: String(startMs),
      end_time: String(endMs),
      page_size: "100",
    };
    if (pageToken) q.page_token = pageToken;
    const d = await feishuCall<{ instance_code_list?: string[]; page_token?: string; has_more?: boolean }>(
      "/open-apis/approval/v4/instances",
      { query: q },
    );
    out.push(...(d.instance_code_list ?? []));
    if (!d.has_more || !d.page_token) break;
    pageToken = d.page_token;
  }
  return out;
}

const deptCache = new Map<string, string>();
async function deptName(id: string | undefined): Promise<string> {
  if (!id) return "";
  if (deptCache.has(id)) return deptCache.get(id)!;
  let name = "";
  try {
    const d = await feishuCall<{ department?: { name?: string } }>(
      `/open-apis/contact/v3/departments/${encodeURIComponent(id)}`,
      { query: { department_id_type: "department_id" } },
    );
    name = d.department?.name?.trim() ?? "";
  } catch {
    name = ""; // ไม่มีสิทธิ์อ่านแผนก → เว้นว่าง รอบดึงจาก Export API จะเติมให้
  }
  deptCache.set(id, name);
  return name;
}

/* ---------- เก็บลงฐานข้อมูล ---------- */

async function getCursors(): Promise<Record<string, number>> {
  const r = await db.prepare("SELECT value FROM app_meta WHERE key = ?").get<{ value: string }>(CURSOR_KEY);
  try {
    return r?.value ? JSON.parse(r.value) : {};
  } catch {
    return {};
  }
}
async function setCursors(v: Record<string, number>): Promise<void> {
  await db
    .prepare("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value")
    .run(CURSOR_KEY, JSON.stringify(v));
}

/** ฟอร์มที่จะดึง: table_id ในเครื่อง ↔ approval_code ของ Feishu */
async function knownForms(): Promise<{ table_id: string; name: string; code: string }[]> {
  return db
    .prepare(
      `SELECT DISTINCT ON (r.table_id) r.table_id, t.name, r.fields->'fields'->>'approval_code' AS code
         FROM feishu_records r JOIN feishu_tables t ON t.table_id = r.table_id
        WHERE t.app_token = 'oa-export' AND COALESCE(r.fields->'fields'->>'approval_code', '') <> ''
        ORDER BY r.table_id, r.modified_time DESC`,
    )
    .all<{ table_id: string; name: string; code: string }>();
}

async function existingCodes(codes: string[]): Promise<Set<string>> {
  if (!codes.length) return new Set();
  const rows = await db
    .prepare(`SELECT fields->'fields'->>'instance_code' AS c FROM feishu_records WHERE fields->'fields'->>'instance_code' = ANY(?::text[])`)
    .all<{ c: string }>(codes);
  return new Set(rows.map((r) => r.c));
}

async function insertDirect(doc: DirectDoc, modifiedMs: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at)
       VALUES (?, ?, ?::jsonb, ?, 'lark', utc_now_text())
       ON CONFLICT (table_id, record_id) DO UPDATE SET
         fields = EXCLUDED.fields,
         modified_time = GREATEST(feishu_records.modified_time, EXCLUDED.modified_time),
         synced_at = utc_now_text()`,
    )
    .run(doc.form_code, doc.oa_key, JSON.stringify(doc).replace(/\u0000/g, ""), modifiedMs);
}

export type DirectSyncResult = { forms: number; listed: number; added: number; refreshed: number; errors: string[]; ms: number };

export async function syncFeishuDirect(opts: { budgetMs?: number; source?: string } = {}): Promise<DirectSyncResult> {
  if (!feishuReady()) throw new Error("ยังไม่ได้ตั้ง FEISHU_BASE_APP_ID / FEISHU_BASE_APP_SECRET");
  const started = Date.now();
  const budget = opts.budgetMs ?? 240_000;
  const now = Date.now();
  const cursors = await getCursors();
  const forms = await knownForms();
  const errors: string[] = [];
  let listed = 0;
  let added = 0;

  // 1) เอกสารใหม่ของแต่ละฟอร์ม
  for (const f of forms) {
    if (Date.now() - started > budget) break;
    const from = Math.max((cursors[f.code] ?? now - FIRST_LOOKBACK_MS) - OVERLAP_MS, now - 30 * 24 * 3600_000);
    try {
      const codes = await listInstanceCodes(f.code, from, now);
      listed += codes.length;
      const have = await existingCodes(codes);
      for (const code of codes) {
        if (have.has(code)) continue;
        if (Date.now() - started > budget) break;
        const inst = await feishuCall<FeishuInstance>(`/open-apis/approval/v4/instances/${encodeURIComponent(code)}`);
        const pending = (inst.task_list ?? []).filter((t) => String(t.status).toUpperCase() === "PENDING");
        const doc = instanceToDoc(
          { ...inst, instance_code: inst.instance_code ?? code, approval_code: inst.approval_code ?? f.code },
          {
            formCode: f.table_id,
            formName: f.name,
            applicant: inst.user_id ? await namesOf([inst.user_id]) : "",
            dept: await deptName(inst.department_id),
            pendingNames: await namesOf(pending.map((t) => t.user_id).filter(Boolean) as string[]),
          },
        );
        await insertDirect(doc, Math.max(Number(inst.start_time) || 0, Number(inst.end_time) || 0, now));
        added++;
      }
      cursors[f.code] = now;
    } catch (e) {
      errors.push(`${f.name}: ${(e as Error).message}`);
    }
  }
  await setCursors(cursors);

  // 2) เอกสารที่ยังรออนุมัติ — ถามสถานะล่าสุด (ใบที่ไม่ได้อัปเดตนานที่สุดก่อน)
  let refreshed = 0;
  const pendingRows = await db
    .prepare(
      `SELECT fields->'fields'->>'instance_code' AS c FROM feishu_records
        WHERE r_status ~ '审批中' AND COALESCE(fields->'fields'->>'instance_code', '') <> ''
        ORDER BY synced_at ASC LIMIT ?`,
    )
    .all<{ c: string }>(PENDING_REFRESH);
  for (const r of pendingRows) {
    if (Date.now() - started > budget) break;
    try {
      const res = await applyLiveApproval({ instanceCode: r.c, status: "" });
      if (res.status) refreshed++;
    } catch (e) {
      errors.push(`refresh ${r.c}: ${(e as Error).message}`);
    }
  }

  const ms = Date.now() - started;
  try {
    await db
      .prepare(`INSERT INTO oa_sync_log (source, pages, fetched, changed, total, ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(opts.source ?? "feishu", forms.length, listed, added + refreshed, 0, ms, errors.length === 0, errors.slice(0, 5).join(" | ") || null);
  } catch { /* log พลาดไม่ทำให้ซิงก์ล้ม */ }

  return { forms: forms.length, listed, added, refreshed, errors, ms };
}

/** ตัวตั้งเวลา: ดึงทุก 15 นาที (ปิดได้ด้วย FEISHU_DIRECT_SYNC=false) */
export function startFeishuDirectScheduler() {
  const g = globalThis as { __feishuDirectTimer?: NodeJS.Timeout; __feishuDirectRunning?: boolean };
  if (g.__feishuDirectTimer || !feishuDirectEnabled()) return;
  const tick = async () => {
    if (g.__feishuDirectRunning) return;
    g.__feishuDirectRunning = true;
    const alert = await import("../system-alert");
    try {
      const r = await syncFeishuDirect({ source: "feishu" });
      if (r.errors.length && r.added + r.refreshed === 0 && r.listed === 0) {
        await alert.reportFailure("feishu-sync", r.errors.join(" | "));
      } else {
        await alert.reportOk("feishu-sync");
      }
      console.log(`[feishu-sync] ฟอร์ม ${r.forms} · พบ ${r.listed} · เพิ่มใหม่ ${r.added} · อัปเดตสถานะ ${r.refreshed} · error ${r.errors.length}`);
    } catch (e) {
      console.error("[feishu-sync] ผิดพลาด", e);
      await alert.reportFailure("feishu-sync", e).catch(() => {});
    } finally {
      g.__feishuDirectRunning = false;
    }
  };
  g.__feishuDirectTimer = setInterval(tick, 15 * 60_000);
  g.__feishuDirectTimer.unref?.();
  setTimeout(tick, 90_000).unref?.();
}
