"use server";

import { revalidatePath } from "next/cache";
import { requireMenuAccess } from "./auth";
import { setDeptBudget } from "./budget";
import { db } from "./db";
import type { ActionState } from "./actions";

/** ตั้ง/แก้งบของแผนกหนึ่งในปีหนึ่ง · เว้นว่าง = เลิกคุมงบแผนกนั้นในปีนั้น */
export async function saveDeptBudgetAction(_prev: ActionState, form: FormData): Promise<ActionState> {
  const user = await requireMenuAccess("budgets");
  const deptId = Number(form.get("department_id"));
  const year = Number(form.get("year"));
  const raw = String(form.get("amount") ?? "").replace(/,/g, "").trim();

  if (!Number.isInteger(deptId) || deptId <= 0) return { error: "ไม่พบแผนก" };
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return { error: "ปีไม่ถูกต้อง" };
  const dept = await db.prepare("SELECT id FROM departments WHERE id = ?").get(deptId);
  if (!dept) return { error: "ไม่พบแผนก" };

  let amount: number | null = null;
  if (raw !== "") {
    amount = Number(raw);
    if (!Number.isFinite(amount) || amount < 0) return { error: "งบต้องเป็นตัวเลขและไม่ติดลบ" };
  }

  await setDeptBudget(deptId, year, amount, user.id);
  revalidatePath("/admin/budgets");
  return { ok: amount === null ? "เลิกคุมงบแผนกนี้แล้ว" : "บันทึกงบแล้ว" };
}
