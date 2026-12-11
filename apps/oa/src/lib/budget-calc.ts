import type { RequestStatus } from "./types";

/**
 * งบประมาณรายแผนก — ส่วนคำนวณล้วน (ไม่แตะฐานข้อมูล ใช้ได้ทั้งเซิร์ฟเวอร์และหน้าฟอร์ม)
 *
 * หลักเดียวกับวงเงินใบหลัก (drawdown.ts): แยก "ใช้แล้ว" (อนุมัติแล้ว) กับ "จองไว้"
 * (ยังรออนุมัติ) แต่นับทั้งสองอย่างเป็นยอดที่ผูกไว้กับงบ — ไม่งั้นสองคนยื่นพร้อมกัน
 * ต่างคนต่างเห็นว่างบยังพอ แล้วทะลุงบไปด้วยกันทั้งคู่
 *
 * รอบงบเป็นรายปีตามปีปฏิทินไทย (1 ม.ค. – 31 ธ.ค. เวลาไทย) นับตามวันที่ยื่น
 */

/** สถานะที่ถือว่าใช้งบไปแล้วจริง */
export const BUDGET_USED: RequestStatus[] = ["APPROVED"];
/** สถานะที่ยังไม่จบแต่กันงบไว้ */
export const BUDGET_RESERVED: RequestStatus[] = ["PENDING", "PRELIM_APPROVED"];

export type BudgetUsage = {
  year: number;
  /** งบที่ตั้งไว้ — null = แผนกนี้ไม่ได้ตั้งงบปีนี้ จึงไม่คุม */
  budget: number | null;
  used: number;
  reserved: number;
  /** ใช้แล้ว + จองไว้ */
  committed: number;
  /** เหลือเท่าไร (ติดลบได้ถ้าเกินไปแล้ว) — null เมื่อไม่ได้ตั้งงบ */
  remaining: number | null;
  usedCount: number;
  reservedCount: number;
};

export function summarizeBudget(
  year: number,
  budget: number | null,
  rows: { status: RequestStatus; amount: number | null }[],
): BudgetUsage {
  let used = 0, reserved = 0, usedCount = 0, reservedCount = 0;
  for (const r of rows) {
    const a = Number(r.amount) || 0;
    if (BUDGET_USED.includes(r.status)) { used += a; usedCount++; }
    else if (BUDGET_RESERVED.includes(r.status)) { reserved += a; reservedCount++; }
  }
  const committed = used + reserved;
  return {
    year, budget, used, reserved, committed,
    remaining: budget === null ? null : budget - committed,
    usedCount, reservedCount,
  };
}

/**
 * คำขอยอด `amount` ทำให้แผนกเกินงบเท่าไร — null = ไม่เกิน หรือแผนกไม่ได้ตั้งงบ
 * `u` ต้องเป็นยอดที่ไม่รวมคำขอใบนี้ ไม่งั้นแก้ใบเดิมแล้วยื่นใหม่จะนับซ้ำ
 * คำขอที่ไม่มียอดเงินไม่ทำให้เกินงบ แม้แผนกจะเกินอยู่แล้วก็ตาม
 */
export function overBudgetBy(u: BudgetUsage | null, amount: number | null): number | null {
  if (!u || u.budget === null) return null;
  const a = Number(amount) || 0;
  if (a <= 0) return null;
  const over = u.committed + a - u.budget;
  return over > 0 ? over : null;
}

/** ปีงบ (ปีปฏิทินตามเวลาไทย) ของเวลาที่ให้มา */
export function bangkokYear(d: Date = new Date()): number {
  return new Date(d.getTime() + 7 * 3600_000).getUTCFullYear();
}

/**
 * ช่วงเวลาของปีงบในรูปเวลา UTC สำหรับเทียบกับ submitted_at
 * ปี 2027 เวลาไทย = 2026-12-31 17:00 UTC ถึงก่อน 2027-12-31 17:00 UTC
 */
export function yearBoundsUtc(year: number): [from: string, to: string] {
  return [`${year - 1}-12-31 17:00:00`, `${year}-12-31 17:00:00`];
}

/** ข้อมูลงบที่ส่งให้หน้าฟอร์ม/หน้าเอกสาร (ไม่รวมยอดของคำขอใบที่กำลังดูอยู่) */
export type BudgetView = BudgetUsage & { deptName: string; budget: number; remaining: number };
