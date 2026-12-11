"use client";

import { useState } from "react";
import { useT } from "@/components/I18nProvider";
import type { Field } from "@/lib/types";
import { BUDGET_OVER_KEY, type CondGroups, type CondRule } from "@/lib/flow";

const OPS: CondRule["op"][] = ["GTE", "LT", "EQ", "NEQ"];
const blank = (): CondRule => ({ field: "", op: "GTE", value: "" });

/**
 * ตัวสร้างเงื่อนไขของขั้นอนุมัติ — ข้อในกลุ่มเดียวกัน "และ" กัน · กลุ่มต่างกัน "หรือ" กัน
 * เช่น (ยอด ≥ 50,000 และ แผนก = การเงิน) หรือ (ประเภท = ลงทุน)
 * ไม่มีข้อไหนเลย = ใช้ขั้นนี้เสมอ · ค่าทั้งหมดส่งไปเป็น JSON ในช่อง cond_json
 */
export default function ConditionBuilder({
  fields,
  initial,
  budgetTracked = false,
}: {
  fields: Field[];
  initial: CondGroups;
  /** ฟอร์มนี้นับเข้างบแผนก — ให้เลือกเงื่อนไข "เกินงบแผนก" ได้ */
  budgetTracked?: boolean;
}) {
  const t = useT();
  const [groups, setGroups] = useState<CondGroups>(initial);
  // ยังโชว์ตัวเลือกนี้ถ้ามีเงื่อนไขที่ตั้งไว้แล้ว แม้ภายหลังจะเลิกติ๊กนับงบ — ไม่งั้นช่องจะว่างเงียบ ๆ
  const showBudget = budgetTracked || groups.some((g) => g.some((r) => r.field === BUDGET_OVER_KEY));

  const update = (gi: number, ri: number, patch: Partial<CondRule>) =>
    setGroups((gs) => gs.map((g, i) => (i !== gi ? g : g.map((r, j) => (j !== ri ? r : { ...r, ...patch })))));
  const removeRule = (gi: number, ri: number) =>
    setGroups((gs) => gs.map((g, i) => (i !== gi ? g : g.filter((_, j) => j !== ri))).filter((g) => g.length > 0));
  const fieldOf = (key: string) => fields.find((f) => f.field_key === key);

  return (
    <div className="space-y-2">
      <input type="hidden" name="cond_json" value={JSON.stringify(groups)} />
      <div className="label">{t("builder.node.cond")}</div>

      {groups.length === 0 && <p className="text-sm text-muted">{t("cond.always")}</p>}

      {groups.map((g, gi) => (
        <div key={gi}>
          {gi > 0 && <div className="my-1.5 text-xs font-semibold uppercase tracking-wide text-primary-text">{t("cond.or")}</div>}
          <div className="space-y-2 rounded-xl bg-surface-2 p-3 ring-1 ring-border">
            {g.map((r, ri) => {
              const f = fieldOf(r.field);
              const isBudget = r.field === BUDGET_OVER_KEY;
              const choices = f && (f.type === "SELECT" || f.type === "DROPDOWN" || f.type === "MULTISELECT") ? f.options : null;
              return (
                <div key={ri} className="flex flex-wrap items-center gap-2">
                  <span className="w-8 shrink-0 text-xs font-semibold text-muted">{ri === 0 ? t("cond.if") : t("cond.and")}</span>
                  <select className="input h-10 w-auto min-w-[10rem] flex-1 py-0 text-sm" value={r.field}
                          aria-label={t("builder.node.condField")}
                          onChange={(e) => {
                            const field = e.target.value;
                            // เงื่อนไขงบมีแค่ "เกิน/ไม่เกิน" — ตั้งค่าที่ใช้บ่อยไว้ให้เลย
                            update(gi, ri, field === BUDGET_OVER_KEY ? { field, op: "EQ", value: "1" } : { field });
                          }}>
                    <option value="">{t("builder.node.condField")}</option>
                    {fields.map((fl) => <option key={fl.id} value={fl.field_key}>{fl.label || fl.field_key}</option>)}
                    {showBudget && <option value={BUDGET_OVER_KEY}>{t("budget.condField")}</option>}
                  </select>
                  {isBudget ? (
                    <select className="input h-10 w-auto min-w-[8rem] flex-1 py-0 text-sm" value={r.value}
                            aria-label={t("builder.node.condValue")}
                            onChange={(e) => update(gi, ri, { op: "EQ", value: e.target.value })}>
                      <option value="1">{t("budget.condOver")}</option>
                      <option value="0">{t("budget.condNotOver")}</option>
                    </select>
                  ) : (<>
                  <select className="input h-10 w-auto py-0 text-sm" value={r.op} aria-label={t("builder.node.cond")}
                          onChange={(e) => update(gi, ri, { op: e.target.value as CondRule["op"] })}>
                    {OPS.map((o) => <option key={o} value={o}>{t(`condOp.${o}`)}</option>)}
                  </select>
                  {choices && (r.op === "EQ" || r.op === "NEQ") ? (
                    <select className="input h-10 w-auto min-w-[8rem] flex-1 py-0 text-sm" value={r.value}
                            aria-label={t("builder.node.condValue")}
                            onChange={(e) => update(gi, ri, { value: e.target.value })}>
                      <option value="">—</option>
                      {choices.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  ) : (
                    <input className="input h-10 w-auto min-w-[8rem] flex-1 py-0 text-sm" value={r.value}
                           inputMode={r.op === "GTE" || r.op === "LT" ? "decimal" : undefined}
                           placeholder={t("builder.node.condValue")} aria-label={t("builder.node.condValue")}
                           onChange={(e) => update(gi, ri, { value: e.target.value })} />
                  )}
                  </>)}
                  <button type="button" className="btn-ghost h-9 min-h-0 px-2 text-[13px] text-no"
                          aria-label={t("common.delete")} onClick={() => removeRule(gi, ri)}>×</button>
                </div>
              );
            })}
            <button type="button" className="btn-ghost h-8 min-h-0 px-2 text-xs"
                    onClick={() => setGroups((gs) => gs.map((x, i) => (i === gi ? [...x, blank()] : x)))}>
              + {t("cond.addAnd")}
            </button>
          </div>
        </div>
      ))}

      <button type="button" className="btn btn-soft h-9 px-3 text-sm"
              onClick={() => setGroups((gs) => [...gs, [blank()]])}>
        + {groups.length === 0 ? t("cond.addFirst") : t("cond.addOr")}
      </button>
      <p className="text-xs text-muted">{t("cond.hint")}</p>
    </div>
  );
}
