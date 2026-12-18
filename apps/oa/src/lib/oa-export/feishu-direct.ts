import "server-only";
import { createHash } from "node:crypto";
import { db } from "../db";
import { feishuCall, feishuReady } from "../lark/feishu-core";
import { putFile } from "../storage";
import { namesOf, thTime, ZH_STATUS } from "./live";

/**
 * ดึงเอกสาร OA จาก Feishu Approval โดยตรง — แหล่งข้อมูลหลักของ OA (แทน OA File Check)
 *
 * ทุกรอบ (ทุก 15 นาที · ไม่เกิน 5 นาที · อ่านไม่เกิน 150 ใบ · หยุดเองถ้าฐานข้อมูลเริ่มช้า):
 *  1. ฟอร์มที่ดึง = FEISHU_APPROVAL_CODES ∪ ตารางในเครื่องที่ table_id เป็น approval code
 *     จับคู่กับตารางเดิม (รวมฟอร์มที่โหลดจาก Excel "upload:<ชื่อ>") ด้วยชื่อฟอร์ม — matchLocalTable
 *  2. ลิสต์ใบที่ "สร้าง" ใน 60 วันล่าสุด (Feishu กรองตามเวลาสร้าง แบ่งช่วงละ 30 วัน หน้าละ 100)
 *  3. อ่านรายละเอียดเฉพาะใบที่ต้องอ่าน (พร้อมกัน 2 ใบ พักระหว่างใบ · คิวรวมทุกฟอร์ม ใบที่ยังไม่เคยอ่านก่อน):
 *     - ใบใหม่ → เพิ่ม · ใบที่ยังรออนุมัติ → อ่านซ้ำทุกชั่วโมง · ใบที่จบแล้วและเคยดึงแล้ว → ไม่ดึงซ้ำ
 *     - ใบที่มีในเครื่องจาก OA File Check แล้วและจบแล้ว → ไม่อ่าน (markKnownLocal)
 *  4. ไฟล์แนบในฟอร์มและในความคิดเห็น → ดาวน์โหลดเก็บใน storage (R2) · ให้ AI อ่านต่อ (ai-read.ts)
 *  5. ใบที่ยังรออนุมัติแต่เก่ากว่า 60 วัน (หลุดจากช่วงลิสต์) → อ่านซ้ำวันละครั้ง
 *  6. ฟอร์มใหม่ที่ยังไม่มีเอกสารในเครื่อง → ดึงย้อนหลังตั้งแต่ปี 2020 (เฉพาะเมื่อตั้ง FEISHU_BACKFILL=true)
 *
 * เอกสารที่เคยมาจาก OA File Check ใช้แถวเดิม (จับคู่ด้วย key "<ฟอร์ม>:<申请编号>" หรือ approval.instance_code)
 * — ไม่เกิดเอกสารซ้ำ
 * ชื่อช่องในฟอร์มเรียนรู้จากเอกสารเดิมของฟอร์มเดียวกัน ให้ dashboard/ยอดเงินอ่านช่องเดิมได้
 *
 * ปิดได้ด้วย FEISHU_DIRECT_SYNC=false
 */

const DAY = 24 * 3600_000;
const WINDOW_MS = 60 * DAY;
const CHUNK_MS = 30 * DAY;
const BACKFILL_FROM = Date.parse("2020-01-01T00:00:00+07:00");
// ฐานข้อมูลเป็นแพ็กเล็ก (0.1 CPU · RAM 256 MB) — ทุกค่าด้านล่างตั้งให้เบาไว้ก่อน
// 15 ธ.ค. 69: รอบแรกที่ดึงได้จริงอ่านพร้อมกัน 5 ใบไม่จำกัดจำนวน + query เลือกฟอร์มที่นับแถวซ้ำทุกแถว → ฐานข้อมูลค้าง 20 นาที
const CONCURRENCY = 2;
const READ_PAUSE_MS = 300;              // พักหลังอ่านแต่ละใบ
const MAX_READS_PER_RUN = 150;          // ที่เหลือรอบถัดไป (ทุก 15 นาที) ไล่ต่อเอง
const DEFAULT_BUDGET_MS = 5 * 60_000;
const DB_SLOW_MS = 1_000;               // SELECT 1 ช้ากว่านี้ = ฐานข้อมูลเริ่มแน่น → หยุดรอบทันที
const CLOSED_RECHECK_MS = DAY;
const PENDING_RECHECK_MS = 60 * 60_000; // ใบค้าง: อ่านซ้ำทุกชั่วโมง (เท่า OA File Check) — ไม่ใช่ทุกรอบ ไม่งั้นกินโควตาจนใบใหม่ไม่ได้อ่าน
// 18 ธ.ค. 69: ใบค้างในช่วง 60 วันมี ~1,470 ใบ (ยื่นไม่เกิน 7 วันแค่ ~420) แต่อ่านได้ 600 ใบ/ชม. → คิวค้าง ~850 ทุกรอบ
// ใบที่ยื่นนานแล้วแทบไม่ขยับ → อ่านซ้ำห่างขึ้นตามอายุใบ
const PENDING_RECHECK_BY_AGE: [maxAgeMs: number, everyMs: number][] = [
  [7 * DAY, PENDING_RECHECK_MS],
  [30 * DAY, 6 * 60 * 60_000],
  [Infinity, DAY],
];
const OLD_PENDING_PER_RUN = 40;
const FILES_PER_RUN = Number(process.env.OA_FILES_PER_RUN) || 20;
const MAX_FILE_TRIES = 5;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export const DIRECT_PREFIX = "fs:";

export function feishuDirectEnabled(): boolean {
  return feishuReady() && process.env.FEISHU_DIRECT_SYNC !== "false";
}

/** ดึงย้อนหลังถึงปี 2020 เฉพาะเมื่อสั่งเปิดเอง (FEISHU_BACKFILL=true) — งานหนัก ไม่ให้เริ่มเองโดยไม่ตั้งใจ */
export function backfillEnabled(): boolean {
  return process.env.FEISHU_BACKFILL === "true";
}

/**
 * จับคู่ฟอร์มใน Feishu กับตารางฟอร์มที่มีในเครื่อง
 * เอกสารเดิมมาจาก OA File Check ซึ่งบางฟอร์มโหลดจาก Excel → table_id เป็น "upload:<ชื่อฟอร์ม>" ไม่ใช่ approval code
 * และชื่อฟอร์มจาก Excel อาจถูกตัดท้าย → ลองตรงตัวก่อน แล้วค่อยเทียบแบบขึ้นต้นเหมือนกัน
 */
export function matchLocalTable(code: string, approvalName: string, tables: { table_id: string; name: string }[]): string | null {
  const norm = (s: string) => s.replace(/^upload:/, "").trim().toLowerCase();
  if (tables.some((t) => t.table_id === code)) return code;
  const want = norm(approvalName);
  if (!want) return null;
  const exact = tables.find((t) => norm(t.name) === want || norm(t.table_id) === want);
  if (exact) return exact.table_id;
  const prefix = tables
    .map((t) => ({ t, n: norm(t.name) || norm(t.table_id) }))
    .filter(({ n }) => Math.min(n.length, want.length) >= 8 && (want.startsWith(n) || n.startsWith(want)))
    .sort((a, b) => b.n.length - a.n.length);
  return prefix[0]?.t.table_id ?? null;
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

export type Seen = { status: string; checked_ms: number; start_ms?: number };

/** ใบค้างต้องอ่านซ้ำทุกกี่ ms — ตามอายุใบ (ไม่รู้เวลายื่น = ทุกชั่วโมง) */
export function pendingRecheckMs(startMs: number | undefined, now: number): number {
  if (!startMs) return PENDING_RECHECK_MS;
  const age = now - startMs;
  return PENDING_RECHECK_BY_AGE.find(([max]) => age < max)![1];
}

/** ใบนี้ต้องอ่านรายละเอียดรอบนี้ไหม */
export function needsRead(seen: Seen | undefined, now: number): boolean {
  if (!seen) return true;
  if (!DONE.has(seen.status)) return now - seen.checked_ms >= pendingRecheckMs(seen.start_ms, now);
  return false; // ใบที่จบแล้วและเคยดึงแล้ว ไม่ดึงซ้ำ
}

/** สถานะในเครื่อง (ภาษาจีนแบบ Lark) → สถานะ Feishu · ใบที่ยังรออนุมัติคืน PENDING */
export function localToLark(status: string | null | undefined): string {
  const s = status ?? "";
  if (/审批中|待审批/.test(s)) return "PENDING";
  if (/已通过|通过/.test(s)) return "APPROVED";
  if (/已拒绝|拒绝/.test(s)) return "REJECTED";
  if (/撤回|撤销|取消/.test(s)) return "CANCELED";
  if (/删除/.test(s)) return "DELETED";
  return "PENDING";
}

/**
 * ใบที่มีในเครื่องอยู่แล้ว (จาก OA File Check) แต่ยังไม่เคยดึงตรง → จดว่าเคยเห็นแล้ว ไม่ต้องอ่านรายละเอียดซ้ำ
 * ใบที่จบแล้ว = ข้ามถาวร · ใบที่ยังรออนุมัติ = ให้อ่าน (สถานะอาจเปลี่ยน) แล้วอ่านซ้ำทุกชั่วโมง
 * หาได้เฉพาะแถวที่มี instance code (approval.instance_code / fields.instance_code) — ใช้ index ทั้งคู่
 */
async function markKnownLocal(codes: string[], approvalCode: string, now: number): Promise<number> {
  if (!codes.length) return 0;
  const rows = await db
    .prepare(
      `SELECT fields->'approval'->>'instance_code' AS c, r_status FROM feishu_records WHERE fields->'approval'->>'instance_code' = ANY(?::text[])
       UNION ALL
       SELECT fields->'fields'->>'instance_code' AS c, r_status FROM feishu_records WHERE fields->'fields'->>'instance_code' = ANY(?::text[])`,
    )
    .all<{ c: string; r_status: string | null }>(codes, codes);
  let n = 0;
  for (const row of rows) {
    const lark = localToLark(row.r_status);
    if (!DONE.has(lark)) continue;
    await db
      .prepare(`INSERT INTO oa_feishu_seen (instance_code, approval_code, status, checked_ms) VALUES (?, ?, ?, ?) ON CONFLICT (instance_code) DO NOTHING`)
      .run(row.c, approvalCode, lark, now);
    n++;
  }
  return n;
}

/** ลำดับการอ่าน: ใบที่ยังไม่เคยอ่านก่อน แล้วค่อยใบที่อ่านไว้นานที่สุด (ทุกฟอร์มรวมคิวเดียว ไม่มีฟอร์มไหนถูกทิ้ง) */
export function readOrder<T extends { seen?: { checked_ms: number } }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.seen ? a.seen.checked_ms : -1) - (b.seen ? b.seen.checked_ms : -1));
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function approvalName(code: string): Promise<string> {
  const d = await feishuCall<{ approval_name?: string }>(`/open-apis/approval/v4/approvals/${encodeURIComponent(code)}`);
  return d.approval_name?.trim() ?? "";
}

/** approval code → table_id ในเครื่อง (จำไว้ใน app_meta feishu_formmap ถามชื่อฟอร์มจาก Feishu ครั้งเดียว) */
async function tableFor(code: string, knownName = ""): Promise<{ table_id: string; name: string }> {
  const map = await metaGet<Record<string, { table_id: string; name: string }>>("feishu_formmap", {});
  if (map[code]) return map[code];
  const name = knownName || (await approvalName(code));
  const tables = await db
    .prepare(`SELECT table_id, name FROM feishu_tables WHERE app_token = 'oa-export'`)
    .all<{ table_id: string; name: string }>();
  const hit = { table_id: matchLocalTable(code, name, tables) ?? code, name };
  map[code] = hit;
  await metaSet("feishu_formmap", map);
  return hit;
}

/**
 * ฟอร์มที่จะดึง = FEISHU_APPROVAL_CODES ∪ ตารางในเครื่องที่ table_id เป็น approval code จริง
 * (ไม่อ่านรหัสฟอร์มจากเนื้อเอกสาร: เอกสารจาก Excel เก็บรหัสไม่ตรงกับ Feishu และการไล่ทุกแถวหนักเกินไป)
 */
async function formsToSync(errors: string[]): Promise<Form[]> {
  const codes = new Set(parseApprovalCodes(process.env.FEISHU_APPROVAL_CODES));
  const tables = await db
    .prepare(`SELECT table_id FROM feishu_tables WHERE app_token = 'oa-export'`)
    .all<{ table_id: string }>();
  for (const t of tables) if (UUID_RE.test(t.table_id)) codes.add(t.table_id);
  const out: Form[] = [];
  for (const code of codes) {
    try {
      const t = await tableFor(code);
      const n = await db.prepare(`SELECT COUNT(*)::int AS n FROM feishu_records WHERE table_id = ?`).get<{ n: number }>(t.table_id);
      out.push({ code, table_id: t.table_id, name: t.name, local: n?.n ?? 0 });
    } catch (e) {
      if (errors.length < 20) errors.push(`ฟอร์ม ${code}: ${(e as Error).message}`);
    }
  }
  return out;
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

async function seenMap(codes: string[]): Promise<Map<string, Seen>> {
  if (!codes.length) return new Map();
  const rows = await db
    .prepare(`SELECT instance_code, status, checked_ms::float8 AS checked_ms, start_ms::float8 AS start_ms FROM oa_feishu_seen WHERE instance_code = ANY(?::text[])`)
    .all<{ instance_code: string; status: string; checked_ms: number; start_ms: number }>(codes);
  return new Map(rows.map((r) => [r.instance_code, { status: r.status, checked_ms: Number(r.checked_ms), start_ms: Number(r.start_ms) }]));
}

type Row = { record_id: string; table_id: string; fields: Record<string, unknown> };

/** key ของเอกสารที่ OA File Check ใช้กับฟอร์มที่โหลดจาก Excel: "<table_id>:<申请编号>" */
export function uploadKey(tableId: string, serial: string | undefined): string | null {
  return tableId.startsWith("upload:") && serial ? `${tableId}:${serial}` : null;
}

/**
 * หาแถวเดิมของใบนี้ — ทุกทางใช้ index (ไม่สแกนทั้งตาราง):
 * 1) primary key: "fs:<code>" หรือ "<upload table>:<申请编号>"   2) approval.instance_code (เอกสารจาก OA File Check)
 * 3) fields.instance_code (แถวที่ดึงตรง)
 */
async function existingRow(code: string, hint?: { table_id: string; serial?: string }): Promise<Row | null> {
  if (hint) {
    for (const key of [DIRECT_PREFIX + code, uploadKey(hint.table_id, hint.serial)]) {
      if (!key) continue;
      const r = await db.prepare(`SELECT record_id, table_id, fields FROM feishu_records WHERE table_id = ? AND record_id = ?`).get<Row>(hint.table_id, key);
      if (r) return r;
    }
  }
  return (
    (await db.prepare(`SELECT record_id, table_id, fields FROM feishu_records WHERE fields->'approval'->>'instance_code' = ? LIMIT 1`).get<Row>(code)) ??
    (await db.prepare(`SELECT record_id, table_id, fields FROM feishu_records WHERE fields->'fields'->>'instance_code' = ? LIMIT 1`).get<Row>(code)) ??
    null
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

/**
 * ดาวน์โหลดไฟล์ที่ยังไม่มีในที่เก็บ
 *
 * ลิงก์ไฟล์ของ Feishu อายุสั้น (OA File Check โหลดทันทีหลังอ่านใบ) — ลิงก์ที่จดไว้ตอนอ่านใบหมดอายุก่อนถึงคิว
 * 17 ธ.ค. 69: ทุกรอบโหลดไม่ได้เลย (0/20) เพราะหยิบไฟล์เก่าสุดก่อนด้วยลิงก์ที่หมดอายุแล้ว ไฟล์ใหม่ไม่ถึงคิว
 * → อ่านใบจาก Feishu ใหม่เพื่อขอลิงก์สดก่อนโหลดทุกครั้ง และไล่ไฟล์ใหม่ก่อน
 */
export async function downloadPendingFiles(limit: number, deadline: number): Promise<{ ok: number; failed: number; codes: Set<string>; firstError: string }> {
  await resetTriesOnce();
  const rows = await db
    .prepare(`SELECT id::int AS id, instance_code, src_key, name FROM oa_files WHERE storage_name IS NULL AND tries < ? ORDER BY id DESC LIMIT ?`)
    .all<{ id: number; instance_code: string; src_key: string; name: string }>(MAX_FILE_TRIES, limit);
  let ok = 0, failed = 0, firstError = "";
  const codes = new Set<string>();
  const fail = async (id: number, msg: string, giveUp = false) => {
    await db
      .prepare(`UPDATE oa_files SET tries = ${giveUp ? "?" : "tries + 1"}, error = ? WHERE id = ?`)
      .run(...(giveUp ? [MAX_FILE_TRIES] : []), msg.slice(0, 300), id);
    failed++;
    firstError ||= msg;
  };

  const byDoc = new Map<string, typeof rows>();
  for (const r of rows) byDoc.set(r.instance_code, [...(byDoc.get(r.instance_code) ?? []), r]);

  for (const [code, files] of byDoc) {
    if (Date.now() > deadline) break;
    let fresh: Map<string, string>;
    try {
      fresh = new Map(collectFiles(await getInstance(code)).map((f) => [f.src_key, f.url]));
    } catch (e) {
      for (const f of files) await fail(f.id, `อ่านใบจาก Feishu ไม่ได้: ${(e as Error).message}`);
      continue;
    }
    for (const r of files) {
      if (Date.now() > deadline) break;
      const url = fresh.get(r.src_key);
      // ไฟล์ถูกลบออกจากใบแล้ว → เลิกลอง
      if (!url) { await fail(r.id, "ไม่พบไฟล์นี้ในใบแล้ว", true); continue; }
      try {
        const res = await fetchFile(url);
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
          .prepare(`UPDATE oa_files SET storage_name = ?, mime = ?, size = ?, sha256 = ?, url = ?, error = NULL, ai_status = CASE WHEN ai_status = 'none' THEN ? ELSE ai_status END WHERE id = ?`)
          .run(storageName, mime, buf.length, sha, url, aiStatus, r.id);
        ok++;
        codes.add(r.instance_code);
      } catch (e) {
        await fail(r.id, (e as Error).message);
      }
    }
  }
  return { ok, failed, codes, firstError };
}

/** โหลดไฟล์ · Feishu ยุ่ง (429/5xx) ลองซ้ำ · ลิงก์ใช้ไม่ได้ Feishu ตอบเป็น JSON แทนไฟล์ → นับว่าล้ม */
async function fetchFile(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { cache: "no-store" });
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || type.startsWith("application/json")) {
      const body = (await res.text().catch(() => "")).slice(0, 120);
      throw new Error(`HTTP ${res.status}${body ? ` ${body}` : ""}`);
    }
    return res;
  }
}

/** ไฟล์ที่เคยล้มครบ 5 ครั้งด้วยลิงก์หมดอายุ (ก่อนแก้) → ให้ลองใหม่ด้วยลิงก์สดอีกรอบ (ทำครั้งเดียว) */
async function resetTriesOnce(): Promise<void> {
  if (await metaGet<boolean>("oa_files_tries_reset_v1", false)) return;
  await db.prepare(`UPDATE oa_files SET tries = 0 WHERE storage_name IS NULL AND tries > 0`).run();
  await metaSet("oa_files_tries_reset_v1", true);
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
  let f: Form;
  if (form) f = form;
  else {
    // มาจาก event (ไม่รู้ฟอร์ม) → จับคู่จาก approval code ของใบ
    const t = inst.approval_code ? await tableFor(inst.approval_code, inst.approval_name ?? "") : { table_id: code, name: "" };
    f = { code: inst.approval_code ?? "", table_id: t.table_id, name: t.name, local: 1 };
  }
  const existing = await existingRow(code, { table_id: f.table_id, serial: inst.serial_number });
  if (!existing) await ensureTable(f, inst.approval_name ?? "");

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
    // ฟอร์มจาก Excel: ใช้ key เดียวกับที่ OA File Check จะส่งมา → รอบ Export ทับแถวเดิม ไม่เกิดเอกสารซ้ำ
    oaKey: existing?.record_id ?? uploadKey(f.table_id, inst.serial_number) ?? DIRECT_PREFIX + code,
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
    // แถวใหม่ในฟอร์มจาก Excel: ติด live ไว้ กันรอบ Export ที่ยังตามไม่ทันทับสถานะย้อนกลับ
    const out = doc.oa_key.startsWith(DIRECT_PREFIX) ? doc
      : { ...doc, live: { status: doc.status, lark, ms: now, at: thTime(now), patch: pick(doc.fields, ["申请状态", "当前处理人", "审批节点", "完成时间"]) } };
    await db
      .prepare(
        `INSERT INTO feishu_records (table_id, record_id, fields, modified_time, origin, synced_at)
         VALUES (?, ?, ?::jsonb, ?, 'lark', utc_now_text())
         ON CONFLICT (table_id, record_id) DO UPDATE SET fields = EXCLUDED.fields,
           modified_time = GREATEST(feishu_records.modified_time, EXCLUDED.modified_time), synced_at = utc_now_text()`,
      )
      .run(doc.form_code, doc.oa_key, clean(out), modified);
  }
  await db
    .prepare(
      `INSERT INTO oa_feishu_seen (instance_code, approval_code, status, checked_ms, start_ms) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (instance_code) DO UPDATE SET status = EXCLUDED.status, checked_ms = EXCLUDED.checked_ms, approval_code = EXCLUDED.approval_code,
         start_ms = CASE WHEN EXCLUDED.start_ms > 0 THEN EXCLUDED.start_ms ELSE oa_feishu_seen.start_ms END`,
    )
    .run(code, f.code, lark, now, Number(inst.start_time) || 0);
  return existing ? "updated" : "added";
}

const pick = (o: Record<string, string>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k] ?? ""]));
const clean = (o: unknown) => JSON.stringify(o).replace(/\\u0000/g, "");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** ตัวคุมงานของรอบ: หมดเวลา · อ่านครบโควตา · ฐานข้อมูลเริ่มช้า → หยุด */
type Run = { deadline: number; reads: number; maxReads: number; stopped: string };
function shouldStop(run: Run): boolean {
  if (run.stopped) return true;
  if (Date.now() > run.deadline) run.stopped = "หมดเวลารอบ";
  else if (run.reads >= run.maxReads) run.stopped = `อ่านครบ ${run.maxReads} ใบของรอบนี้`;
  return Boolean(run.stopped);
}
async function dbSlow(): Promise<boolean> {
  const t = Date.now();
  await db.prepare("SELECT 1 AS ok").get();
  return Date.now() - t > DB_SLOW_MS;
}

async function pool<T>(items: T[], n: number, run: Run, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async () => {
    while (i < items.length && !shouldStop(run)) {
      const x = items[i++];
      run.reads++; // จองโควตาก่อนอ่าน — คนงานอีกตัวจะได้เห็นทันที ไม่อ่านเกินโควตา
      await fn(x);
      if (run.reads % 10 === 0 && (await dbSlow())) run.stopped = "ฐานข้อมูลตอบช้า — หยุดรอบนี้ไว้ก่อน";
      await sleep(READ_PAUSE_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

/* =====================================================================
 * รอบซิงก์
 * ===================================================================== */

export type DirectSyncResult = {
  forms: number; listed: number; read: number; added: number; updated: number;
  backfilling: string[]; filesOk: number; filesFailed: number; errors: string[]; ms: number; stopped: string; queued: number; skippedLocal: number; fileError?: string;
};

export async function syncFeishuDirect(opts: { budgetMs?: number; source?: string; maxReads?: number } = {}): Promise<DirectSyncResult> {
  if (!feishuReady()) throw new Error("ยังไม่ได้ตั้ง FEISHU_BASE_APP_ID / FEISHU_BASE_APP_SECRET");
  const started = Date.now();
  const run: Run = { deadline: started + (opts.budgetMs ?? DEFAULT_BUDGET_MS), reads: 0, maxReads: opts.maxReads ?? MAX_READS_PER_RUN, stopped: "" };
  const now = Date.now();
  const errors: string[] = [];
  const r: DirectSyncResult = { forms: 0, listed: 0, read: 0, added: 0, updated: 0, backfilling: [], filesOk: 0, filesFailed: 0, errors, ms: 0, stopped: "", queued: 0, skippedLocal: 0 };
  if (await dbSlow()) {
    r.stopped = "ฐานข้อมูลตอบช้า — ข้ามรอบนี้";
    r.ms = Date.now() - started;
    return r;
  }
  const forms = await formsToSync(errors);
  r.forms = forms.length;
  const backfill = await metaGet<Record<string, number>>("feishu_backfill", {});
  const listedAll = new Set<string>();

  const readMany = async (codes: string[], f: Form) => {
    await pool(codes, CONCURRENCY, run, async (code) => {
      try {
        const res = await syncOneInstance(code, f);
        r.read++;
        if (res === "added") r.added++; else r.updated++;
      } catch (e) {
        if (errors.length < 20) errors.push(`${f.name || f.code} ${code}: ${(e as Error).message}`);
      }
    });
  };

  // (2)(3) ใบที่สร้างใน 60 วันล่าสุด — ลิสต์ทุกฟอร์มก่อน (เรียก Feishu อย่างเดียว) แล้วอ่านตามคิวรวม
  const queue: { code: string; f: Form; seen?: Seen }[] = [];
  for (const f of forms) {
    if (Date.now() > run.deadline) break;
    try {
      for (const [a, b] of chunks(now - WINDOW_MS, now)) {
        const codes = await listInstanceCodes(f.code, a, b);
        r.listed += codes.length;
        codes.forEach((c) => listedAll.add(c));
        let seen = await seenMap(codes);
        const unseen = codes.filter((c) => !seen.has(c));
        const known = await markKnownLocal(unseen, f.code, now);
        r.skippedLocal += known;
        if (known) seen = await seenMap(codes);
        for (const c of codes) if (needsRead(seen.get(c), now)) queue.push({ code: c, f, seen: seen.get(c) });
      }
    } catch (e) {
      if (errors.length < 20) errors.push(`${f.name || f.code}: ${(e as Error).message}`);
    }
  }
  r.queued = queue.length;
  await pool(readOrder(queue), CONCURRENCY, run, async (x) => {
    try {
      const res = await syncOneInstance(x.code, x.f);
      r.read++;
      if (res === "added") r.added++; else r.updated++;
    } catch (e) {
      if (errors.length < 20) errors.push(`${x.f.name || x.f.code} ${x.code}: ${(e as Error).message}`);
    }
  });

  // (6) ดึงย้อนหลังตั้งแต่ 2020 ทีละช่วง — เฉพาะเมื่อเปิด FEISHU_BACKFILL=true และฟอร์มยังไม่มีเอกสารในเครื่อง
  for (const f of forms) {
    if (!backfillEnabled() || shouldStop(run)) break;
    try {
      const bfDone = backfill[f.code];
      if (f.local === 0 || (bfDone !== undefined && bfDone < now - WINDOW_MS)) {
        let from = bfDone ?? BACKFILL_FROM;
        const until = now - WINDOW_MS;
        while (from < until && !shouldStop(run)) {
          const to = Math.min(from + CHUNK_MS, until);
          const codes = await listInstanceCodes(f.code, from, to);
          const seen = await seenMap(codes);
          await readMany(codes.filter((c) => !seen.has(c)), f);
          if (shouldStop(run)) break;
          from = to;
          backfill[f.code] = from;
          await metaSet("feishu_backfill", backfill);
        }
        if (from < until) r.backfilling.push(f.name || f.code);
      }
    } catch (e) {
      if (errors.length < 20) errors.push(`${f.name || f.code}: ${(e as Error).message}`);
    }
  }

  // (5) ใบที่ยังรออนุมัติแต่หลุดช่วง 60 วัน → วันละครั้ง
  // ไม่ join ด้วย expression (หนัก) — ดึงผู้สมัครมาจำนวนจำกัด แล้วกรองกับ oa_feishu_seen ทีหลัง
  if (!shouldStop(run)) {
    const cand = await db
      .prepare(
        `SELECT COALESCE(NULLIF(fields->'approval'->>'instance_code', ''), fields->'fields'->>'instance_code') AS c, table_id
           FROM feishu_records
          WHERE r_status ~ '审批中'
            AND COALESCE(NULLIF(fields->'approval'->>'instance_code', ''), fields->'fields'->>'instance_code', '') <> ''
          LIMIT 300`,
      )
      .all<{ c: string; table_id: string }>();
    const fresh = cand.filter((x) => !listedAll.has(x.c));
    const seen = await seenMap(fresh.map((x) => x.c));
    const todo = fresh
      .filter((x) => { const s = seen.get(x.c); return !s || s.checked_ms < now - CLOSED_RECHECK_MS; })
      .slice(0, OLD_PENDING_PER_RUN);
    await pool(todo, CONCURRENCY, run, async (x) => {
      try {
        await syncOneInstance(x.c, forms.find((y) => y.table_id === x.table_id));
        r.read++; r.updated++;
      } catch (e) {
        if (errors.length < 20) errors.push(`pending ${x.c}: ${(e as Error).message}`);
      }
    });
  }

  // (4) ดาวน์โหลดไฟล์แนบที่ยังไม่มี
  if (Date.now() < run.deadline && !run.stopped.startsWith("ฐานข้อมูล")) {
    const d = await downloadPendingFiles(FILES_PER_RUN, run.deadline);
    r.filesOk = d.ok; r.filesFailed = d.failed; r.fileError = d.firstError;
    for (const code of d.codes) await refreshDocFiles(code).catch(() => {});
  }

  r.stopped = run.stopped;
  r.ms = Date.now() - started;
  try {
    await db
      .prepare(`INSERT INTO oa_sync_log (source, pages, fetched, changed, total, ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(opts.source ?? "feishu", forms.length, r.listed, r.added + r.updated, 0, r.ms, errors.length === 0, errors.slice(0, 5).join(" | ") || null);
  } catch { /* log พลาดไม่ทำให้ซิงก์ล้ม */ }
  return r;
}

/** ตัวตั้งเวลา: ทุก 15 นาที (ปิดได้ด้วย FEISHU_DIRECT_SYNC=false) */
export function startFeishuDirectScheduler() {
  const g = globalThis as { __feishuDirectTimer?: NodeJS.Timeout; __feishuDirectRunning?: boolean };
  if (g.__feishuDirectTimer || !feishuDirectEnabled()) {
    if (!feishuReady()) console.log("[feishu-sync] ปิดอยู่: ยังไม่ได้ตั้ง FEISHU_BASE_APP_ID / FEISHU_BASE_APP_SECRET");
    else if (!g.__feishuDirectTimer) console.log("[feishu-sync] ปิดอยู่: FEISHU_DIRECT_SYNC=false");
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
        `[feishu-sync] ฟอร์ม ${r.forms} · พบ ${r.listed} · มีในเครื่องแล้ว(จบแล้ว) ${r.skippedLocal} · ต้องอ่าน ${r.queued} · อ่าน ${r.read} (ใหม่ ${r.added}) · ไฟล์ ${r.filesOk}/${r.filesOk + r.filesFailed}` +
          (r.backfilling.length ? ` · กำลังดึงย้อนหลัง: ${r.backfilling.join(", ")}` : "") +
          (r.stopped ? ` · หยุด: ${r.stopped}` : "") +
          (r.fileError ? ` · ไฟล์ล้ม: ${r.fileError.slice(0, 120)}` : "") +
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
