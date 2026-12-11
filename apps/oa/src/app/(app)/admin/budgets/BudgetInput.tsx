"use client";

import { useActionState } from "react";
import { saveDeptBudgetAction } from "@/lib/budget-actions";
import type { ActionState } from "@/lib/actions";
import { useT } from "@/components/I18nProvider";
import { SubmitButton } from "@/components/ui";

const initial: ActionState = {};

/** ช่องกรอกงบของแผนกหนึ่งแถว — บันทึกทีละแผนก แก้แถวหนึ่งไม่กระทบแถวอื่น */
export default function BudgetInput({
  deptId,
  deptName,
  year,
  amount,
}: {
  deptId: number;
  deptName: string;
  year: number;
  amount: number | null;
}) {
  const t = useT();
  const [state, action] = useActionState(saveDeptBudgetAction, initial);
  return (
    <form action={action} className="flex items-center justify-end gap-2">
      <input type="hidden" name="department_id" value={deptId} />
      <input type="hidden" name="year" value={year} />
      <input
        name="amount"
        inputMode="decimal"
        className="input h-9 w-36 py-0 text-right tabular-nums"
        defaultValue={amount === null ? "" : String(amount)}
        placeholder={t("budget.noBudget")}
        aria-label={t("budget.amountFor", { dept: deptName })}
      />
      <SubmitButton className="btn btn-soft h-9 px-3 text-sm">{t("common.save")}</SubmitButton>
      {state.error && <span role="alert" className="text-xs text-no">{state.error}</span>}
      {state.ok && <span role="status" className="text-xs text-ok">✓</span>}
    </form>
  );
}
