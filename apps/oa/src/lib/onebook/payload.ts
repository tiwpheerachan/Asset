import type { AiFinal, OaDoc } from "../oa-export/client";
import { signedFileUrl } from "./file-link";

/**
 * แปลงเอกสาร OA → ข้อมูลที่ ONEBOOK ต้องการ (ช่องมาตรฐานใน extracted.ai)
 * doc_date จำเป็น: วันที่ในใบกำกับ (AI) → วันที่อนุมัติ → วันที่ยื่น
 */

type Approval = {
  department?: { name?: string };
  ended_at?: string | null;
  timeline?: { type?: string; node?: string; time?: string; by?: { name?: string } | null }[];
};

const s = (v: unknown) => (v == null ? "" : String(v).trim());
const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** "2026-12-16 09:30" / "16/12/2026" / "20261216" → "2026-12-16" (ไม่ใช่วันที่ = null) */
export function isoDate(v: unknown): string | null {
  const t = s(v);
  if (!t) return null;
  let m = t.match(/(\d{4})[-/.年]?(\d{1,2})[-/.月]?(\d{1,2})/);
  let y: number, mo: number, d: number;
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = t.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else return null;
  if (y > 2400) y -= 543; // พ.ศ.
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function field(fields: Record<string, unknown>, re: RegExp): string {
  for (const [k, v] of Object.entries(fields)) if (re.test(k) && s(v)) return s(v);
  return "";
}

/** ผู้อนุมัติจาก timeline (ใบที่ดึงตรงจาก Feishu) หรือช่องในฟอร์ม (ใบเก่า) */
export function approversOf(oa: OaDoc): { name: string; node: string; at: string | null }[] {
  const ap = (oa as unknown as { approval?: Approval }).approval;
  const out = (ap?.timeline ?? [])
    .filter((t) => ["PASS", "AUTO_PASS"].includes(String(t.type ?? "").toUpperCase()) && t.by?.name)
    .map((t) => ({ name: s(t.by?.name), node: s(t.node), at: t.time ? s(t.time) : null }));
  if (out.length) return out;
  const raw = field(oa.fields ?? {}, /^(审批人|审批记录|ผู้อนุมัติ)$/);
  return raw ? raw.split(/[,，;、\n]+/).map((n) => ({ name: n.trim(), node: "", at: null })).filter((x) => x.name) : [];
}

export function buildExtracted(oa: OaDoc, oaKey: string, amount: number | null) {
  const fields = (oa.fields ?? {}) as Record<string, unknown>;
  const ap = (oa as unknown as { approval?: Approval }).approval;
  const files = oa.attachments?.files ?? [];
  const finals = files.map((f) => f.ai?.final).filter(Boolean) as AiFinal[];
  // ใบหลัก = ใบที่ AI อ่านยอดได้มากสุด (มักเป็นใบกำกับภาษี)
  const main = [...finals].sort((a, b) => (num(b.total) ?? 0) - (num(a.total) ?? 0))[0] ?? null;

  const approvedAt = isoDate(ap?.ended_at) ?? isoDate(fields["完成时间"]);
  const submittedAt = isoDate(fields["发起时间"]);
  const grand = num(main?.total) ?? amount;
  const vat = num(main?.tax);
  const sub = num(main?.subtotal) ?? (grand != null && vat != null ? Math.round((grand - vat) * 100) / 100 : null);

  return {
    oa_key: oaKey,
    serial: oa.serial,
    form: oa.form_name,
    status: oa.status,
    applicant: s(fields["发起人"]) || null,
    department: s(ap?.department?.name) || s(fields["发起人部门"]) || null,
    submitted_at: submittedAt,
    approved_at: approvedAt,
    approvers: approversOf(oa),
    amount,
    ai: {
      doc_date: isoDate(main?.doc_date) ?? approvedAt ?? submittedAt,
      doc_number: s(main?.doc_no) || field(fields, /发票号|invoice\s*no|เลขที่ใบกำกับ/i) || null,
      vendor: s(main?.seller) || field(fields, /供应商|收款人|payee|vendor|ผู้ขาย|ผู้รับเงิน/i) || null,
      tax_id: field(fields, /税号|纳税人识别号|tax\s*id|เลขประจำตัวผู้เสียภาษี|เลขผู้เสียภาษี/i) || null,
      subtotal: sub,
      vat_amount: vat,
      grand_total: grand,
      currency: s(main?.currency) || "THB",
      lines: (main?.items ?? []).map((i) => ({
        description: s(i.description),
        quantity: num(i.qty),
        unit_price: num(i.unit_price),
        line_amount: num(i.amount),
      })),
      doc_type: main?.doc_type ?? null,
      low_confidence: main?.low_confidence ?? [],
    },
    fields,
    files: files.map((f) => ({ name: f.name, mime: f.mime ?? null, url: signedFileUrl(f.download), ai: f.ai?.final ?? null })),
  };
}
