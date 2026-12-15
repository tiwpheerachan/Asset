import "server-only";
import { createHash } from "node:crypto";
import { db } from "../db";
import { feishuCall, feishuReady } from "../lark/feishu-core";
import { putFile } from "../storage";
import { namesOf, thTime, ZH_STATUS } from "./live";

/**
 * ดึงเอกสาร OA จาก Feishu Approval โดยตรง — แหล่งข้อมูลหลักของ OA (แทน OA File Check)
 *
 * ทุกรอบ (ทุก 15 นาที):
 *  1. ฟอร์มที่ดึง = FEISHU_APPROVAL_CODES (ตั้งใน env) ∪ ฟอร์มที่มีเอกสารในเครื่องอยู่แล้ว
 *  2. ลิสต์ใบที่ "สร้าง" ใน 60 วันล่าสุด (Feishu กรองตามเวลาสร้าง แบ่งช่วงละ 30 วัน หน้าละ 100)
 *  3. อ่านรายละเอียดเฉพาะใบที่ต้องอ่าน (พร้อมกัน 5 ใบ):
 *     - ใบใหม่ → เพิ่ม · ใบที่ยังรออนุมัติ → อ่านทุกรอบ · ใบที่ปิดแล้ว → อ่านซ้ำวันละครั้ง
 *  4. ไฟล์แนบในฟอร์มและในความคิดเห็น → ดาวน์โหลดเก็บใน storage (R2) · ให้ AI อ่านต่อ (ai-read.ts)
 *  5. ใบที่ยังรออนุมัติแต่เก่ากว่า 60 วัน (หลุดจากช่วงลิสต์) → อ่านซ้ำวันละครั้ง
 *  6. ฟอร์มใหม่ที่ยังไม่มีเอกสารในเครื่อง → ดึงย้อนหลังตั้งแต่ปี 2020 ครั้งเดียว (ทยอยทำทีละช่วง)
 *
 * เอกสารที่เคยมาจาก OA File Check ใช้แถวเดิม (จับคู่ด้วย instance_code) — ไม่เกิดเอกสารซ้ำ
 * ชื่อช่องในฟอร์มเรียนรู้จากเอกสารเดิมของฟอร์มเดียวกัน ให้ dashboard/ยอดเงินอ่านช่องเดิมได้
 *
 * ปิดได้ด้วย FEISHU_DIRECT_SYNC=false
 */

const DAY = 24 * 3600_000;
const WINDOW_MS = 60 * DAY;
const CHUNK_MS = 30 * DAY;
const BACKFILL_FROM = Date.parse("2020-01-01T00:00:00+07:00");
const CONCURRENCY = 5;
const CLOSED_RECHECK_MS = DAY;
const OLD_PENDING_PER_RUN = 300;
const FILES_PER_RUN = 60;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export const DIRECT_PREFIX = "fs:";

export function feishuDirectEnabled(): boolean {
  return feishuReady() && process.env.FEISHU_DIRECT_SYNC !== "false";
}

/* =====================================================================
 * ส่วนแปลงข้อมูล (ฟังก์ชันล้วน — เทสต์ได้)
 * ===================================================================== */

export type FeishuWidget = { id?: string; name?: string; type?: string; value?: unknown; ext?: unknown; option?: unknown };
export type FeishuTask = { id?: string; node_name?: string; node_id?: string; status?: string; user_id?: string; start_time?: string; end_time?: string };
export type FeishuFile = { url?: string; title?: string; file_size?: number; type?: string };
export type FeishuComment = { id?: string; user_id?: string; comment?: string; create_time?: string; files?: FeishuFile[] };
export type FeishuTimeline = {
  type?: string; create_time?: string; user_id?: string; user_id_list?: string[]; task_id?: string;
  comment?: string; cc_user_list?: { user_id?: string }[]; files?: FeishuFile[]; node_key?: string;
};
export type FeishuInstance = {
  approval_code?: string; approval_name?: string; instance_code?: string; serial_number?: string;
  status?: string; start_time?: string; end_time?: string; user_id?: string; department_id?: string;
  form?: string; task_list?: FeishuTask[]; comment_list?: FeishuComment[]; timeline?: FeishuTimeline[];
};

const DONE = new Set(["APPROVED", "REJECTED", "CANCELED", "DELETED"]);
const isFileWidget = (t?: string) => /attachment|image/i.test(t ?? "");

export function parseForm(form: string | undefined): FeishuWidget[] {
  if (!form) return [];
  try {
    const arr = JSON.parse(form);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/** ค่าของช่องในฟอร์ม → ข้อความ (รูปแบบเดียวกับที่เก็บใน feishu_records) */
export function widgetText(w: FeishuWidget): string {
  const v = w.value;
  if (v == null) return "";
  if (isFileWidget(w.type)) {
    const n = Array.isArray(v) ? v.length : 1;
    return n ? `${n} file(s)` : "";
  }
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    // ตารางรายการ (fieldList) = แถวละ array ของช่องย่อย
    if (v.some((x) => Array.isArray(x))) {
      return JSON.stringify(
        (v as FeishuWidget[][]).map((row) =>
          Object.fromEntries((Array.isArray(row) ? row : []).map((c) => [c.name ?? c.id ?? "", widgetText(c)])),
        ),
      );
    }
    return v
      .map((x) => (typeof x === "object" && x ? ((x as { name?: string; text?: string }).name ?? (x as { text?: string }).text ?? JSON.stringify(x)) : String(x)))
      .join(", ");
  }
  if (typeof v === "object") {
    const o = v as { text?: string; name?: string; start?: string; end?: string };
    if (o.start || o.end) return [o.start, o.end].filter(Boolean).join(" ~ ");
    return o.text ?? o.name ?? JSON.stringify(v);
  }
  return String(v);
}

/**
 * เรียนรู้ชื่อช่อง: widget id → ชื่อช่องที่เอกสารเดิม (จาก OA File Check) ใช้
 * จับคู่ตามลำดับ: ชื่อตรงกัน → ชื่ออยู่ในรูป "en&zh" → ค่าตรงกันแบบไม่ซ้ำ
 */
export function learnKeyMap(widgets: FeishuWidget[], existing: Record<string, unknown>): Record<string, string> {
  const map: Record<string, string> = {};
  const keys = Object.keys(existing);
  const used = new Set<string>();
  const take = (w: FeishuWidget, k: string) => { if (w.id) { map[w.id] = k; used.add(k); } };
  for (const w of widgets) {
    const name = (w.name ?? "").trim();
    if (!w.id || !name) continue;
    if (keys.includes(name)) { take(w, name); continue; }
    const k = keys.find((x) => !used.has(x) && x.split("&").map((s) => s.trim()).includes(name));
    if (k) take(w, k);
  }
  for (const w of widgets) {
    if (!w.id || map[w.id]) continue;
    const val = widgetText(w);
    if (!val) continue;
    const hits = keys.filter((k) => !used.has(k) && String(existing[k] ?? "") === val);
    if (hits.length === 1) take(w, hits[0]);
  }
  return map;
}

export type FileRef = { src_key: string; source: "form" | "comment"; field: string; name: string; url: string; size: number };

/** หาไฟล์แนบทั้งหมดของใบ: ช่องไฟล์/รูปในฟอร์ม (รวมในตารางรายการ) + ไฟล์ในความคิดเห็นและใน timeline */
export function collectFiles(inst: FeishuInstance): FileRef[] {
  const out: FileRef[] = [];
  const seen = new Set<string>();
  const push = (f: FileRef) => { if (f.url && !seen.has(f.src_key)) { seen.add(f.src_key); out.push(f); } };

  const walk = (widgets: FeishuWidget[], prefix: string) => {
    for (const w of widgets) {
      const field = (w.name ?? w.id ?? "").trim();
      if (Array.isArray(w.value) && w.value.some((x) => Array.isArray(x))) {
        (w.value as FeishuWidget[][]).forEach((row, i) => walk(Array.isArray(row) ? row : [], `${prefix}${w.id ?? field}[${i}].`));
        continue;
      }
      if (!isFileWidget(w.type) || w.value == null) continue;
      const vals = Array.isArray(w.value) ? w.value : [w.value];
      const names = typeof w.ext === "string" ? w.ext.split(",").map((s) => s.trim()) : [];
      vals.forEach((v, i) => {
        const o = typeof v === "object" && v ? (v as { url?: string; name?: string; title?: string }) : null;
        const url = o ? o.url ?? "" : String(v);
        const name = o?.name || o?.title || names[i] || fileNameFromUrl(url) || `${field || "file"}-${i + 1}`;
        push({ src_key: `form:${prefix}${w.id ?? field}:${i}`, source: "form", field, name, url, size: 0 });
      });
    }
  };
  walk(parseForm(inst.form), "");

  for (const c of inst.comment_list ?? []) {
    (c.files ?? []).forEach((f, i) =>
      push({ src_key: `comment:${c.id ?? c.create_time}:${i}`, source: "comment", field: "comment", name: f.title || fileNameFromUrl(f.url ?? "") || `comment-${i + 1}`, url: f.url ?? "", size: Number(f.file_size) || 0 }),
    );
  }
  for (const t of inst.timeline ?? []) {
    (t.files ?? []).forEach((f, i) =>
      push({ src_key: `timeline:${t.task_id ?? t.create_time}:${i}`, source: "comment", field: "comment", name: f.title || fileNameFromUrl(f.url ?? "") || `comment-${i + 1}`, url: f.url ?? "", size: Number(f.file_size) || 0 }),
    );
  }
  return out;
}

function fileNameFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const n = decodeURIComponent(u.pathname.split("/").pop() || "");
    return /\.[a-z0-9]{2,5}$/i.test(n) ? n : "";
  } catch {
    return "";
  }
}

const TL_RESULT: Record<string, string> = {
  START: "发起", PASS: "通过", REJECT: "拒绝", AUTO_PASS: "自动通过", AUTO_REJECT: "自动拒绝",
  REMOVE_REPEAT: "去重", TRANSFER: "转交", ADD_APPROVER_BEFORE: "前加签", ADD_APPROVER: "加签",
  ADD_APPROVER_AFTER: "后加签", DELETE_APPROVER: "减签", ROLLBACK_SELECTED: "退回", ROLLBACK: "退回",
  CANCEL: "撤回", DELETE: "删除", CC: "抄送",
};

type Person = { name: string; user_id: string };
export type DocFile = {
  id: string; field: string; name: string; mime: string; size: number; sha256: string; download: string;
  ai: { status: string; final?: unknown; error?: string | null } | null;
};

export type DirectDoc = {
  oa_key: string; form_code: string; form_name: string; serial: string; status: string; updated_at: string;
  fields: Record<string, string>;
  approval: {
    status: string; sender: Person; department: { name: string; id: string };
    sent_at: string; ended_at: string | null;
    timeline: { type: string; node: string; result: string; time: string; by: Person | null; comment: string | null; people: Person[] }[];
  };
  attachments: { files: DocFile[] };
  flags: { cancelled: boolean; low_confidence_files: number; ai_errors: number; ai_pending: number };
  source: "feishu-direct";
};

/**
 * แปลง instance จาก Feishu เป็นเอกสารรูปแบบเดียวกับที่ OA ใช้แสดงผล
 * ชื่อช่องระบบ (发起人/发起时间/…) ตรงกับที่ trigger feishu_records_scalars ใช้คำนวณคอลัมน์ r_*
 */
export function instanceToDoc(
  inst: FeishuInstance,
  ctx: {
    oaKey: string; formCode: string; formName: string;
    names: Record<string, string>; dept?: string; keyMap?: Record<string, string>; files?: DocFile[];
  },
): DirectDoc {
  const code = inst.instance_code ?? "";
  const lark = String(inst.status ?? "").toUpperCase();
  const status = ZH_STATUS[lark] ?? lark;
  const start = Number(inst.start_time) || 0;
  const end = Number(inst.end_time) || 0;
  const done = DONE.has(lark);
  const person = (id?: string): Person => ({ user_id: id ?? "", name: (id && ctx.names[id]) || "" });

  const fields: Record<string, string> = {};
  for (const w of parseForm(inst.form)) {
    const key = (w.id && ctx.keyMap?.[w.id]) || (w.name ?? "").trim() || w.id || "";
    if (key) fields[key] = widgetText(w);
  }

  const tasks = inst.task_list ?? [];
  const pending = tasks.filter((t) => String(t.status).toUpperCase() === "PENDING");
  const nodeOfTask = new Map(tasks.map((t) => [t.id, t.node_name ?? ""]));
  const pendingNames = [...new Set(pending.map((t) => person(t.user_id).name).filter(Boolean))].join(", ");

  Object.assign(fields, {
    instance_code: code,
    approval_code: inst.approval_code ?? "",
    申请编号: inst.serial_number ?? "",
    申请状态: status,
    发起人: person(inst.user_id).name,
    发起人部门: ctx.dept ?? "",
    发起时间: start ? thTime(start) : "",
    完成时间: done && end ? thTime(end) : "",
    审批节点: done ? "" : [...new Set(pending.map((t) => t.node_name).filter(Boolean))].join(", "),
    当前处理人: done ? "" : pendingNames,
  });

  const timeline: DirectDoc["approval"]["timeline"] = (inst.timeline ?? []).map((t) => {
    const type = String(t.type ?? "").toUpperCase();
    const people = [...(t.user_id_list ?? []), ...(t.cc_user_list ?? []).map((c) => c.user_id ?? "")].filter(Boolean).map(person);
    return {
      type,
      node: (t.task_id && nodeOfTask.get(t.task_id)) || "",
      result: TL_RESULT[type] ?? type,
      time: Number(t.create_time) ? thTime(Number(t.create_time)) : "",
      by: t.user_id ? person(t.user_id) : null,
      comment: t.comment ? safeComment(t.comment) : null,
      people,
    };
  });
  if (!done) {
    for (const t of pending) {
      timeline.push({
        type: "PENDING", node: t.node_name ?? "", result: "审批中",
        time: Number(t.start_time) ? thTime(Number(t.start_time)) : "",
        by: null, comment: null, people: [person(t.user_id)],
      });
    }
  }

  const files = ctx.files ?? [];
  return {
    oa_key: ctx.oaKey,
    form_code: ctx.formCode,
    form_name: ctx.formName || inst.approval_name || "",
    serial: inst.serial_number ?? "",
    status,
    updated_at: thTime(Math.max(start, end, ...((inst.timeline ?? []).map((t) => Number(t.create_time) || 0)))),
    fields,
    approval: {
      status,
      sender: person(inst.user_id),
      department: { name: ctx.dept ?? "", id: inst.department_id ?? "" },
      sent_at: start ? thTime(start) : "",
      ended_at: done && end ? thTime(end) : null,
      timeline,
    },
    attachments: { files },
    flags: {
      cancelled: lark === "CANCELED" || lark === "DELETED",
      low_confidence_files: files.filter((f) => Array.isArray((f.ai?.final as { low_confidence?: unknown[] } | undefined)?.low_confidence) && ((f.ai!.final as { low_confidence: unknown[] }).low_confidence.length > 0)).length,
      ai_errors: files.filter((f) => f.ai?.status === "error").length,
      ai_pending: files.filter((f) => f.ai?.status === "pending").length,
    },
    source: "feishu-direct",
  };
}

/** ความคิดเห็นใน timeline บางครั้งเป็น JSON {"text": "..."} */
function safeComment(s: string): string {
  try {
    const j = JSON.parse(s);
    return typeof j === "object" && j && typeof j.text === "string" ? j.text : s;
  } catch {
    return s;
  }
}

/** แบ่งช่วงเวลาเป็นช่วงละไม่เกิน 30 วัน (ข้อจำกัดของ API ลิสต์ใบ) */
export function chunks(from: number, to: number, size = CHUNK_MS): [number, number][] {
  const out: [number, number][] = [];
  for (let a = from; a < to; a += size) out.push([a, Math.min(a + size, to)]);
  return out;
}

/** ใบนี้ต้องอ่านรายละเอียดรอบนี้ไหม */
export function needsRead(seen: { status: string; checked_ms: number } | undefined, now: number): boolean {
  if (!seen) return true;
  if (!DONE.has(seen.status)) return true;
  return now - seen.checked_ms >= CLOSED_RECHECK_MS;
}

/* =====================================================================
 * ส่วนเรียก Feishu
 * ===================================================================== */

async function listInstanceCodes(approvalCode: string, startMs: number, endMs: number): Promise<string[]> {
  const out: string[] = [];
  let pageToken = "";
  for (let guard = 0; guard < 500; guard++) {
    const q: Record<string, string> = { approval_code: approvalCode, start_time: String(startMs), end_time: String(endMs), page_size: "100" };
    if (pageToken) q.page_token = pageToken;
    const d = await feishuCall<{ instance_code_list?: string[]; page_token?: string; has_more?: boolean }>("/open-apis/approval/v4/instances", { query: q });
    out.push(...(d.instance_code_list ?? []));
    if (!d.has_more || !d.page_token) break;
    pageToken = d.page_token;
  }
  return out;
}

async function getInstance(code: string): Promise<FeishuInstance> {
  return feishuCall<FeishuInstance>(`/open-apis/approval/v4/instances/${encodeURIComponent(code)}`, { query: { user_id_type: "user_id" } });
}

const nameCache = new Map<string, string>();
/** user_id → ชื่อ: cache ในเครื่อง (oa_people) ก่อน ไม่เจอค่อยถาม Contact API */
async function resolveNames(ids: string[]): Promise<Record<string, string>> {
  const want = [...new Set(ids.filter(Boolean))];
  const miss = want.filter((id) => !nameCache.has(id));
  if (miss.length) {
    const local = await namesOfMap(miss);
    for (const [k, v] of Object.entries(local)) if (v) nameCache.set(k, v);
    const still = miss.filter((id) => !nameCache.has(id));
    for (let i = 0; i < still.length; i += 50) {
      const qs = new URLSearchParams({ user_id_type: "user_id" });
      for (const id of still.slice(i, i + 50)) qs.append("user_ids", id);
      try {
        const d = await feishuCall<{ items?: { user_id?: string; name?: string }[] }>(`/open-apis/contact/v3/users/batch?${qs}`);
        for (const u of d.items ?? []) if (u.user_id && u.name) nameCache.set(u.user_id, u.name);
      } catch { /* ไม่มีสิทธิ์อ่านรายชื่อ → เว้นชื่อว่าง */ }
      for (const id of still.slice(i, i + 50)) if (!nameCache.has(id)) nameCache.set(id, "");
    }
  }
  return Object.fromEntries(want.map((id) => [id, nameCache.get(id) ?? ""]));
}

async function namesOfMap(ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const id of ids) out[id] = await namesOf([id]);
  return out;
}

const deptCache = new Map<string, string>();
async function deptName(id: string | undefined): Promise<string> {
  if (!id) return "";
  if (deptCache.has(id)) return deptCache.get(id)!;
  let name = "";
  try {
    const d = await feishuCall<{ department?: { name?: string } }>(`/open-apis/contact/v3/departments/${encodeURIComponent(id)}`, { query: { department_id_type: "department_id" } });
    name = d.department?.name?.trim() ?? "";
  } catch { name = ""; }
  deptCache.set(id, name);
  return name;
}

/* =====================================================================
 * ส่วนฐานข้อมูล
 * ===================================================================== */

async function metaGet<T>(key: string, dflt: T): Promise<T> {
  const r = await db.prepare("SELECT value FROM app_meta WHERE key = ?").get<{ value: string }>(key);
  try { return r?.value ? (JSON.parse(r.value) as T) : dflt; } catch { return dflt; }
}
async function metaSet(key: string, v: unknown): Promise<void> {
  await db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value").run(key, JSON.stringify(v));
}

type Form = { code: string; table_id: string; name: string; local: number };

/** ฟอร์มที่จะดึง: จาก env FEISHU_APPROVAL_CODES (คั่นด้วย , หรือขึ้นบรรทัด) + ฟอร์มที่มีในเครื่องแล้ว */
export function parseApprovalCodes(env: string | undefined): string[] {
  return [...new Set((env ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

async function formsToSync(): Promise<Form[]> {
  const known = await db
    .prepare(
      `SELECT DISTINCT ON (r.fields->'fields'->>'approval_code') r.fields->'fields'->>'approval_code' AS code, r.table_id, t.name,
              (SELECT COUNT(*)::int FROM feishu_records x WHERE x.table_id = r.table_id) AS local
         FROM feishu_records r JOIN feishu_tables t ON t.table_id = r.table_id
        WHERE COALESCE(r.fields->'fields'->>'approval_code', '') <> ''
        ORDER BY r.fields->'fields'->>'approval_code', r.modified_time DESC`,
    )
    .all<{ code: string; table_id: string; name: string; local: number }>();
  const byCode = new Map(known.map((f) => [f.code, f]));
  for (const code of parseApprovalCodes(process.env.FEISHU_APPROVAL_CODES)) {
    if (!byCode.has(code)) byCode.set(code, { code, table_id: code, name: "", local: 0 });
  }
  return [...byCode.values()];
}

async function ensureTable(f: Form, approvalName: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO feishu_tables (table_id, app_token, name, record_count, last_synced_at)
       VALUES (?, 'oa-export', ?, 0, utc_now_text())
       ON CONFLICT (table_id) DO UPDATE SET name = CASE WHEN feishu_tables.name = '' THEN EXCLUDED.name ELSE feishu_tables.name END,
                                            last_synced_at = utc_now_text()`,
    )
    .run(f.table_id, approvalName || f.name || f.code);
  if (!f.name) f.name = approvalName;
}

async function seenMap(codes: string[]): Promise<Map<string, { status: string; checked_ms: number }>> {
  if (!codes.length) return new Map();
  const rows = await db
    .prepare(`SELECT instance_code, status, checked_ms::float8 AS checked_ms FROM oa_feishu_seen WHERE instance_code = ANY(?::text[])`)
    .all<{ instance_code: string; status: string; checked_ms: number }>(codes);
  return new Map(rows.map((r) => [r.instance_code, { status: r.status, checked_ms: Number(r.checked_ms) }]));
}

async function existingRow(code: string): Promise<{ record_id: string; table_id: string; fields: Record<string, unknown> } | null> {
  return (
    (await db
      .prepare(`SELECT record_id, table_id, fields FROM feishu_records WHERE fields->'fields'->>'instance_code' = ? LIMIT 1`)
      .get<{ record_id: string; table_id: string; fields: Record<string, unknown> }>(code)) ?? null
  );
}

/** ไฟล์ของใบนี้ในรูปที่ใช้แสดงผล */
async function docFiles(code: string): Promise<DocFile[]> {
  const rows = await db
    .prepare(`SELECT id::int AS id, field, name, mime, size::float8 AS size, sha256, storage_name, ai_status, ai_final, ai_error FROM oa_files WHERE instance_code = ? ORDER BY id`)
    .all<{ id: number; field: string; name: string; mime: string; size: number; sha256: string; storage_name: string | null; ai_status: string; ai_final: unknown; ai_error: string | null }>(code);
  return rows.map((r) => ({
    id: `f${r.id}`, field: r.field, name: r.name, mime: r.mime, size: Number(r.size), sha256: r.sha256,
    download: r.storage_name ? `/api/oa-files/f${r.id}` : "",
    ai: r.ai_status === "none" ? null : { status: r.ai_status, final: r.ai_final, error: r.ai_error },
  }));
}

async function upsertFileRefs(code: string, refs: FileRef[]): Promise<void> {
  for (const f of refs) {
    // ลิงก์ Feishu หมดอายุ → อัปเดตลิงก์ใหม่ทุกครั้งที่อ่าน (ไฟล์ที่ยังโหลดไม่สำเร็จจะได้ลองด้วยลิงก์สด)
    await db
      .prepare(
        `INSERT INTO oa_files (instance_code, src_key, source, field, name, size, url)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (instance_code, src_key) DO UPDATE SET url = EXCLUDED.url, name = EXCLUDED.name,
           tries = CASE WHEN oa_files.storage_name IS NULL THEN 0 ELSE oa_files.tries END`,
      )
      .run(code, f.src_key, f.source, f.field, f.name, f.size, f.url);
  }
}

const MIME: Record<string, string> = {
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", doc: "application/msword", csv: "text/csv",
};
export function guessMime(name: string, header?: string | null): string {
  const h = (header ?? "").split(";")[0].trim();
  if (h && h !== "application/octet-stream") return h;
  return MIME[(name.split(".").pop() ?? "").toLowerCase()] ?? (h || "application/octet-stream");
}

/** ดาวน์โหลดไฟล์ที่ยังไม่มีในที่เก็บ — ลองซ้ำได้ 5 ครั้ง (ลิงก์ใหม่มาทุกครั้งที่อ่านใบซ้ำ) */
async function downloadPendingFiles(limit: number, deadline: number): Promise<{ ok: number; failed: number; codes: Set<string> }> {
  const rows = await db
    .prepare(`SELECT id::int AS id, instance_code, name, url FROM oa_files WHERE storage_name IS NULL AND tries < 5 AND url <> '' ORDER BY id LIMIT ?`)
    .all<{ id: number; instance_code: string; name: string; url: string }>(limit);
  let ok = 0, failed = 0;
  const codes = new Set<string>();
  for (const r of rows) {
    if (Date.now() > deadline) break;
    try {
      const res = await fetch(r.url, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_FILE_BYTES) throw new Error(`ไฟล์ใหญ่เกิน ${MAX_FILE_BYTES / 1024 / 1024} MB`);
      const mime = guessMime(r.name, res.headers.get("content-type"));
      const sha = createHash("sha256").update(buf).digest("hex");
      const ext = (r.name.match(/\.([a-z0-9]{1,8})$/i)?.[1] ?? "bin").toLowerCase();
      const storageName = `oa-${sha.slice(0, 32)}.${ext}`;
      await putFile(storageName, buf, mime);
      // AI อ่านเฉพาะ PDF/รูป (ใบแจ้งหนี้/ใบเสร็จ) — ไฟล์อื่นข้าม
      const aiStatus = /pdf|image\//i.test(mime) ? "pending" : "skip";
      await db
        .prepare(`UPDATE oa_files SET storage_name = ?, mime = ?, size = ?, sha256 = ?, error = NULL, ai_status = CASE WHEN ai_status = 'none' THEN ? ELSE ai_status END WHERE id = ?`)
        .run(storageName, mime, buf.length, sha, aiStatus, r.id);
      ok++;
      codes.add(r.instance_code);
    } catch (e) {
      await db.prepare(`UPDATE oa_files SET tries = tries + 1, error = ? WHERE id = ?`).run((e as Error).message.slice(0, 300), r.id);
      failed++;
    }
  }
  return { ok, failed, codes };
}

/** อัปเดตรายการไฟล์ในเอกสาร (หลังดาวน์โหลด/AI อ่านเสร็จ) */
export async function refreshDocFiles(code: string): Promise<void> {
  const row = await existingRow(code);
  if (!row || row.fields?.source !== "feishu-direct") return;
  const files = await docFiles(code);
  const flags = {
    cancelled: Boolean((row.fields.flags as { cancelled?: boolean } | undefined)?.cancelled),
    low_confidence_files: files.filter((f) => ((f.ai?.final as { low_confidence?: unknown[] } | undefined)?.low_confidence?.length ?? 0) > 0).length,
    ai_errors: files.filter((f) => f.ai?.status === "error").length,
    ai_pending: files.filter((f) => f.ai?.status === "pending").length,
  };
  await db
    .prepare(`UPDATE feishu_records SET fields = fields || jsonb_build_object('attachments', jsonb_build_object('files', ?::jsonb), 'flags', ?::jsonb), synced_at = utc_now_text() WHERE record_id = ?`)
    .run(JSON.stringify(files), JSON.stringify(flags), row.record_id);
}

/**
 * อ่านใบเดียวจาก Feishu แล้วเขียนลงเครื่อง
 * - ใบที่มาจาก OA File Check: ใช้แถวเดิม อัปเดตเนื้อหา/สถานะ/timeline แต่คงไฟล์แนบและผล AI เดิมไว้
 * - ใบใหม่: แถว "fs:<instance_code>"
 */
export async function syncOneInstance(code: string, form?: Form): Promise<"added" | "updated"> {
  const inst = await getInstance(code);
  inst.instance_code ??= code;
  const lark = String(inst.status ?? "").toUpperCase();
  const existing = await existingRow(code);
  const f: Form = form ?? { code: inst.approval_code ?? "", table_id: existing?.table_id ?? inst.approval_code ?? code, name: "", local: 1 };
  await ensureTable(f, inst.approval_name ?? "");

  // ชื่อช่อง: ใช้ map ที่เรียนรู้ไว้ · ถ้ามีแถวเดิมจาก OA File Check ก็เรียนเพิ่มจากใบนี้
  const keyMaps = await metaGet<Record<string, Record<string, string>>>("feishu_keymap", {});
  const widgets = parseForm(inst.form);
  if (existing && existing.fields?.source !== "feishu-direct") {
    const learned = learnKeyMap(widgets, (existing.fields?.fields as Record<string, unknown>) ?? {});
    const before = JSON.stringify(keyMaps[f.code] ?? {});
    keyMaps[f.code] = { ...learned, ...(keyMaps[f.code] ?? {}) };
    if (JSON.stringify(keyMaps[f.code]) !== before) await metaSet("feishu_keymap", keyMaps);
  }

  const refs = collectFiles(inst);
  await upsertFileRefs(code, refs);

  const ids = [inst.user_id ?? "", ...(inst.task_list ?? []).map((t) => t.user_id ?? ""),
    ...(inst.timeline ?? []).flatMap((t) => [t.user_id ?? "", ...(t.user_id_list ?? []), ...(t.cc_user_list ?? []).map((c) => c.user_id ?? "")])];
  const doc = instanceToDoc(inst, {
    oaKey: existing?.record_id ?? DIRECT_PREFIX + code,
    formCode: existing?.table_id ?? f.table_id,
    formName: f.name,
    names: await resolveNames(ids),
    dept: await deptName(inst.department_id),
    keyMap: keyMaps[f.code],
    files: await docFiles(code),
  });

  const now = Date.now();
  const modified = Math.max(Number(inst.start_time) || 0, Number(inst.end_time) || 0, ...(inst.timeline ?? []).map((t) => Number(t.create_time) || 0));
  if (existing && existing.fields?.source !== "feishu-direct") {
    // แถวจาก OA File Check: แทนที่เนื้อหา แต่คงไฟล์แนบ/ผลตรวจ/ธงเดิม + ทำเครื่องหมาย live กันรอบ Export ที่เก่ากว่าทับ
    const live = { status: doc.status, lark, ms: now, at: thTime(now), patch: pick(doc.fields, ["申请状态", "当前处理人", "审批节点", "完成时间"]) };
    const merged = { ...existing.fields, ...doc, oa_key: existing.record_id, source: existing.fields?.source ?? "oa-export",
      fields: { ...((existing.fields?.fields as object) ?? {}), ...doc.fields },
      attachments: existing.fields?.attachments ?? doc.attachments, flags: existing.fields?.flags ?? doc.flags, live };
    await db
      .prepare(`UPDATE feishu_records SET fields = ?::jsonb, modified_time = GREATEST(modified_time, ?), synced_at = utc_now_text() WHERE record_id = ? AND table_id = ?`)
      .run(clean(merged), modified, existing.record_id, existing.table_id);
  } else {
    await db
      .prepare(
        `INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at)
         VALUES (?, ?, ?::jsonb, ?, 'lark', utc_now_text())
         ON CONFLICT (table_id, record_id) DO UPDATE SET fields = EXCLUDED.fields,
           modified_time = GREATEST(feishu_records.modified_time, EXCLUDED.modified_time), synced_at = utc_now_text()`,
      )
      .run(doc.form_code, doc.oa_key, clean(doc), modified);
  }
  await db
    .prepare(
      `INSERT INTO oa_feishu_seen (instance_code, approval_code, status, checked_ms) VALUES (?, ?, ?, ?)
       ON CONFLICT (instance_code) DO UPDATE SET status = EXCLUDED.status, checked_ms = EXCLUDED.checked_ms, approval_code = EXCLUDED.approval_code`,
    )
    .run(code, f.code, lark, now);
  return existing ? "updated" : "added";
}

const pick = (o: Record<string, string>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k] ?? ""]));
const clean = (o: unknown) => JSON.stringify(o).replace(/\\u0000/g, "");

async function pool<T>(items: T[], n: number, deadline: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async () => { while (i < items.length && Date.now() < deadline) { const x = items[i++]; await fn(x); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

/* =====================================================================
 * รอบซิงก์
 * ===================================================================== */

export type DirectSyncResult = {
  forms: number; listed: number; read: number; added: number; updated: number;
  backfilling: string[]; filesOk: number; filesFailed: number; errors: string[]; ms: number;
};

export async function syncFeishuDirect(opts: { budgetMs?: number; source?: string } = {}): Promise<DirectSyncResult> {
  if (!feishuReady()) throw new Error("ยังไม่ได้ตั้ง FEISHU_BASE_APP_ID / FEISHU_BASE_APP_SECRET");
  const started = Date.now();
  const deadline = started + (opts.budgetMs ?? 10 * 60_000);
  const now = Date.now();
  const forms = await formsToSync();
  const backfill = await metaGet<Record<string, number>>("feishu_backfill", {});
  const errors: string[] = [];
  const r: DirectSyncResult = { forms: forms.length, listed: 0, read: 0, added: 0, updated: 0, backfilling: [], filesOk: 0, filesFailed: 0, errors, ms: 0 };
  const listedAll = new Set<string>();

  const readMany = async (codes: string[], f: Form) => {
    await pool(codes, CONCURRENCY, deadline, async (code) => {
      try {
        const res = await syncOneInstance(code, f);
        r.read++;
        if (res === "added") r.added++; else r.updated++;
      } catch (e) {
        if (errors.length < 20) errors.push(`${f.name || f.code} ${code}: ${(e as Error).message}`);
      }
    });
  };

  for (const f of forms) {
    if (Date.now() > deadline) break;
    try {
      // (6) ฟอร์มใหม่ที่ยังไม่มีเอกสารในเครื่อง → ดึงย้อนหลังตั้งแต่ 2020 ทีละช่วง (ทำต่อรอบถัดไปได้)
      const bfDone = backfill[f.code];
      if (f.local === 0 || (bfDone !== undefined && bfDone < now - WINDOW_MS)) {
        let from = bfDone ?? BACKFILL_FROM;
        const until = now - WINDOW_MS;
        while (from < until && Date.now() < deadline) {
          const to = Math.min(from + CHUNK_MS, until);
          const codes = await listInstanceCodes(f.code, from, to);
          const seen = await seenMap(codes);
          await readMany(codes.filter((c) => !seen.has(c)), f);
          if (Date.now() > deadline) break;
          from = to;
          backfill[f.code] = from;
          await metaSet("feishu_backfill", backfill);
        }
        if (from < until) r.backfilling.push(f.name || f.code);
      }

      // (2)(3) ใบที่สร้างใน 60 วันล่าสุด
      for (const [a, b] of chunks(now - WINDOW_MS, now)) {
        if (Date.now() > deadline) break;
        const codes = await listInstanceCodes(f.code, a, b);
        r.listed += codes.length;
        codes.forEach((c) => listedAll.add(c));
        const seen = await seenMap(codes);
        await readMany(codes.filter((c) => needsRead(seen.get(c), now)), f);
      }
      f.local = Math.max(f.local, 1);
    } catch (e) {
      if (errors.length < 20) errors.push(`${f.name || f.code}: ${(e as Error).message}`);
    }
  }

  // (5) ใบที่ยังรออนุมัติแต่หลุดช่วง 60 วัน (หรือมาจาก OA File Check และยังไม่เคยอ่านตรง) → วันละครั้ง
  if (Date.now() < deadline) {
    const old = await db
      .prepare(
        `SELECT r.fields->'fields'->>'instance_code' AS c, r.fields->'fields'->>'approval_code' AS a, r.table_id
           FROM feishu_records r LEFT JOIN oa_feishu_seen s ON s.instance_code = r.fields->'fields'->>'instance_code'
          WHERE r.r_status ~ '审批中' AND COALESCE(r.fields->'fields'->>'instance_code', '') <> ''
            AND (s.checked_ms IS NULL OR s.checked_ms < ?)
          ORDER BY s.checked_ms NULLS FIRST LIMIT ?`,
      )
      .all<{ c: string; a: string; table_id: string }>(now - CLOSED_RECHECK_MS, OLD_PENDING_PER_RUN);
    const todo = old.filter((x) => !listedAll.has(x.c));
    await pool(todo, CONCURRENCY, deadline, async (x) => {
      try {
        const f = forms.find((y) => y.code === x.a) ?? { code: x.a, table_id: x.table_id, name: "", local: 1 };
        await syncOneInstance(x.c, f);
        r.read++; r.updated++;
      } catch (e) {
        if (errors.length < 20) errors.push(`pending ${x.c}: ${(e as Error).message}`);
      }
    });
  }

  // (4) ดาวน์โหลดไฟล์แนบที่ยังไม่มี
  if (Date.now() < deadline) {
    const d = await downloadPendingFiles(FILES_PER_RUN, deadline);
    r.filesOk = d.ok; r.filesFailed = d.failed;
    for (const code of d.codes) await refreshDocFiles(code).catch(() => {});
  }

  r.ms = Date.now() - started;
  try {
    await db
      .prepare(`INSERT INTO oa_sync_log (source, pages, fetched, changed, total, ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(opts.source ?? "feishu", forms.length, r.listed, r.added + r.updated, 0, r.ms, errors.length === 0, errors.slice(0, 5).join(" | ") || null);
  } catch { /* log พลาดไม่ทำให้ซิงก์ล้ม */ }
  if (r.read > 0) { try { await db.prepare("ANALYZE feishu_records").run(); } catch { /* ไม่สำคัญ */ } }
  return r;
}

/** ตัวตั้งเวลา: ทุก 15 นาที (ปิดได้ด้วย FEISHU_DIRECT_SYNC=false) */
export function startFeishuDirectScheduler() {
  const g = globalThis as { __feishuDirectTimer?: NodeJS.Timeout; __feishuDirectRunning?: boolean };
  if (g.__feishuDirectTimer || !feishuDirectEnabled()) {
    if (!feishuReady()) console.log("[feishu-sync] ปิดอยู่: ยังไม่ได้ตั้ง FEISHU_BASE_APP_ID / FEISHU_BASE_APP_SECRET");
    return;
  }
  const tick = async () => {
    if (g.__feishuDirectRunning) return;
    g.__feishuDirectRunning = true;
    const alert = await import("../system-alert");
    try {
      const r = await syncFeishuDirect({ source: "feishu" });
      // ล้มทั้งรอบ (ไม่ได้อะไรเลยและมี error) = แจ้งแอดมิน · ล้มบางใบ = log ไว้ รอบหน้าลองใหม่
      if (r.errors.length && r.read === 0 && r.listed === 0) await alert.reportFailure("feishu-sync", r.errors.join(" | "));
      else await alert.reportOk("feishu-sync");
      console.log(
        `[feishu-sync] ฟอร์ม ${r.forms} · พบ ${r.listed} · อ่าน ${r.read} (ใหม่ ${r.added}) · ไฟล์ ${r.filesOk}/${r.filesOk + r.filesFailed}` +
          (r.backfilling.length ? ` · กำลังดึงย้อนหลัง: ${r.backfilling.join(", ")}` : "") +
          (r.errors.length ? ` · error ${r.errors.length}: ${r.errors[0]}` : ""),
      );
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
  console.log("[feishu-sync] เริ่มตัวตั้งเวลา ทุก 15 นาที");
}
