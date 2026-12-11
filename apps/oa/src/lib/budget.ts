import "server-only";
import { db } from "./db";
import { getActiveFields, getTemplate } from "./queries";
import {
  BUDGET_RESERVED,
  BUDGET_USED,
  bangkokYear,
  overBudgetBy,
  summarizeBudget,
  yearBoundsUtc,
  type BudgetUsage,
  type BudgetView,
} from "./budget-calc";
import { BUDGET_OVER_KEY } from "./flow";
import type { FormValues } from "./form";
import type { RequestStatus } from "./types";

/**
 * งบประมาณรายแผนก — ส่วนที่อ่าน/เขียนฐานข้อมูล (ตัวคำนวณอยู่ใน budget-calc.ts)
 *
 * ยอดที่นับ = คำขอจากฟอร์มที่ติ๊ก "นับเข้างบแผนก" · ของแผนกนั้น (ตามที่บันทึกไว้ตอนยื่น)
 * · ยื่นในปีนั้นตามเวลาไทย · สถานะอนุมัติแล้วหรือยังรออนุมัติ
 */

const COUNTED: RequestStatus[] = [...BUDGET_USED, ...BUDGET_RESERVED];

/** งบที่ตั้งไว้ของแผนกในปีนั้น — null = ไม่ได้ตั้ง */
export async function getDeptBudget(deptId: number, year: number): Promise<number | null> {
  const row = (await db
    .prepare("SELECT amount FROM department_budgets WHERE department_id = ? AND year = ?")
    .get(deptId, year)) as { amount: number } | undefined;
  return row ? Number(row.amount) : null;
}

/** ยอดการใช้งบของแผนกในปีนั้น · `excludeRequestId` = ไม่นับใบนี้ (ใบที่กำลังยื่น/แก้) */
export async function deptBudgetUsage(
  deptId: number,
  year: number,
  excludeRequestId = 0,
): Promise<BudgetUsage> {
  const [from, to] = yearBoundsUtc(year);
  const marks = COUNTED.map(() => "?").join(",");
  const rows = (await db
    .prepare(
      `SELECT r.status, r.amount
         FROM requests r JOIN form_templates t ON t.id = r.template_id
        WHERE r.department_id = ? AND t.budget_tracked = 1
          AND r.status IN (${marks}) AND r.id <> ?
          AND r.submitted_at IS NOT NULL
          AND r.submitted_at::timestamp >= ?::timestamp AND r.submitted_at::timestamp < ?::timestamp`,
    )
    .all(deptId, ...COUNTED, excludeRequestId, from, to)) as { status: RequestStatus; amount: number | null }[];
  return summarizeBudget(year, await getDeptBudget(deptId, year), rows);
}

/**
 * งบแผนกที่เกี่ยวกับคำขอใบหนึ่ง — null เมื่อไม่ต้องแสดง/ไม่ต้องคุม
 * (ฟอร์มไม่ได้นับเข้างบ · ไม่รู้แผนก · แผนกไม่ได้ตั้งงบปีนั้น)
 * ไม่รวมยอดของใบนี้เอง ผู้เรียกบวกยอดของใบนี้เองถ้าต้องการ
 */
export async function budgetForRequest(opts: {
  templateId: number;
  deptId: number | null;
  requestId?: number;
  year?: number;
}): Promise<BudgetUsage | null> {
  if (!opts.deptId) return null;
  const tpl = await getTemplate(opts.templateId);
  if (!tpl || !tpl.budget_tracked) return null;
  const u = await deptBudgetUsage(opts.deptId, opts.year ?? bangkokYear(), opts.requestId ?? 0);
  return u.budget === null ? null : u;
}

/** ยอดเงินของคำขอจากช่องที่ตั้ง role = AMOUNT */
async function amountOf(templateId: number, data: FormValues): Promise<number | null> {
  const f = (await getActiveFields(templateId)).find((x) => x.field_role === "AMOUNT");
  if (!f) return null;
  const n = Number(String(data[f.field_key] ?? "").replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * ตอนสร้างสายอนุมัติ: บันทึกแผนกของคำขอ (ครั้งแรกที่ยื่นเท่านั้น) แล้วคืน data
 * ที่เติมช่องสมมุติ "เกินงบแผนก" ให้เงื่อนไขของขั้นอนุมัติใช้ตัดสินได้
 */
export async function withBudgetFlag(
  requestId: number,
  templateId: number,
  requesterDeptId: number | null,
  data: FormValues,
): Promise<FormValues> {
  await db
    .prepare("UPDATE requests SET department_id = COALESCE(department_id, ?) WHERE id = ?")
    .run(requesterDeptId, requestId);
  const row = (await db.prepare("SELECT department_id FROM requests WHERE id = ?").get(requestId)) as
    | { department_id: number | null }
    | undefined;
  const u = await budgetForRequest({ templateId, deptId: row?.department_id ?? requesterDeptId, requestId });
  const over = overBudgetBy(u, await amountOf(templateId, data));
  return { ...data, [BUDGET_OVER_KEY]: over !== null ? "1" : "0" };
}

export type DeptBudgetRow = BudgetUsage & { department_id: number; name: string; active: number };

/** ภาพรวมงบทุกแผนกของปีนั้น สำหรับหน้าแอดมิน */
export async function listBudgetOverview(year: number): Promise<DeptBudgetRow[]> {
  const depts = (await db
    .prepare("SELECT id, name, active FROM departments ORDER BY active DESC, name")
    .all()) as { id: number; name: string; active: number }[];
  const out: DeptBudgetRow[] = [];
  for (const d of depts) {
    const u = await deptBudgetUsage(d.id, year);
    // แผนกที่ปิดไปแล้วและไม่มีทั้งงบและยอด ไม่ต้องรกตาราง
    if (!d.active && u.budget === null && u.committed === 0) continue;
    out.push({ ...u, department_id: d.id, name: d.name, active: d.active });
  }
  return out;
}

/** ตั้ง/แก้งบ · amount = null คือเลิกคุมงบแผนกนั้นในปีนั้น */
export async function setDeptBudget(deptId: number, year: number, amount: number | null, by: number) {
  if (amount === null) {
    await db.prepare("DELETE FROM department_budgets WHERE department_id = ? AND year = ?").run(deptId, year);
    return;
  }
  await db
    .prepare(
      `INSERT INTO department_budgets (department_id, year, amount, updated_by, updated_at)
       VALUES (?,?,?,?, utc_now_text())
       ON CONFLICT (department_id, year)
       DO UPDATE SET amount = EXCLUDED.amount, updated_by = EXCLUDED.updated_by, updated_at = utc_now_text()`,
    )
    .run(deptId, year, amount, by);
}

/**
 * งบแผนกสำหรับแสดงบนฟอร์ม/หน้าเอกสาร — แผนกใช้ที่บันทึกไว้ในคำขอถ้ามี ไม่งั้นแผนกปัจจุบันของผู้ยื่น
 * ปีใช้ปีที่ยื่นถ้ายื่นแล้ว ไม่งั้นปีนี้ · null = ไม่ต้องแสดง
 */
export async function budgetView(opts: {
  templateId: number;
  deptId: number | null;
  requestId?: number;
  submittedAt?: string | null;
}): Promise<BudgetView | null> {
  const year = opts.submittedAt ? bangkokYear(new Date(opts.submittedAt.includes("T") ? opts.submittedAt : `${opts.submittedAt.replace(" ", "T")}Z`)) : bangkokYear();
  const u = await budgetForRequest({ templateId: opts.templateId, deptId: opts.deptId, requestId: opts.requestId, year });
  if (!u || u.budget === null || u.remaining === null) return null;
  const d = (await db.prepare("SELECT name FROM departments WHERE id = ?").get(opts.deptId)) as { name: string } | undefined;
  return { ...u, budget: u.budget, remaining: u.remaining, deptName: d?.name ?? "" };
}
