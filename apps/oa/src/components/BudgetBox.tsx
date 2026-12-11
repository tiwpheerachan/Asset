"use client";

import { useI18n } from "@/components/I18nProvider";
import { money } from "@/lib/format";
import { overBudgetBy, type BudgetView } from "@/lib/budget-calc";

/**
 * งบแผนกเทียบกับคำขอใบนี้ — ใช้ทั้งตอนกรอกฟอร์มและบนหน้าเอกสาร
 *
 * คำถามที่คนดูถามคือ "ใบนี้ทำให้แผนกเกินงบไหม" ตัวเลขที่ตอบคำถามนั้น (เหลือหลังใบนี้)
 * จึงใหญ่ที่สุด ส่วนยอดใช้แล้ว/จองไว้เป็นที่มาของมัน
 * `view` ไม่รวมยอดของใบนี้ — กล่องนี้บวกให้เอง
 */
export default function BudgetBox({ view, amount }: { view: BudgetView; amount: number | null }) {
  const { t, locale } = useI18n();
  const mine = Math.max(Number(amount) || 0, 0);
  const after = view.remaining - mine;
  const over = overBudgetBy(view, amount);
  const pct = (n: number) => (view.budget > 0 ? Math.min(100, Math.max(0, (n / view.budget) * 100)) : 0);

  return (
    <section className="card space-y-3" aria-label={t("budget.boxTitle")}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="h-sect">{t("budget.boxTitle")}</h2>
        <span className="badge tone-neutral">{view.deptName} · {view.year}</span>
      </div>

      <div>
        <div className="text-xs text-muted">{t("budget.afterThis")}</div>
        <div className={`text-[26px] font-semibold leading-none tabular-nums ${over !== null ? "text-no" : "text-ok"}`}>
          {money(after, locale)}
        </div>
        <div className="mt-1 text-xs text-muted">{t("budget.ofBudget", { amount: money(view.budget, locale) })}</div>
      </div>

      <div className="flex h-2.5 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
        <div className="h-full bg-ok" style={{ width: `${pct(view.used)}%` }} />
        <div className="h-full bg-wait" style={{ width: `${pct(view.reserved)}%` }} />
        <div className={`h-full ${over !== null ? "bg-no" : "bg-primary"}`} style={{ width: `${pct(mine)}%` }} />
      </div>

      <dl className="grid grid-cols-3 gap-2 text-xs">
        <div><dt className="text-muted">{t("budget.used")}</dt><dd className="tabular-nums">{money(view.used, locale)}</dd></div>
        <div><dt className="text-muted">{t("budget.reserved")}</dt><dd className="tabular-nums">{money(view.reserved, locale)}</dd></div>
        <div><dt className="text-muted">{t("budget.thisRequest")}</dt><dd className="tabular-nums">{money(mine, locale)}</dd></div>
      </dl>

      {over !== null && (
        <p role="status" className="rounded-xl p-3 text-sm font-medium"
           style={{ background: "var(--c-no-soft)", color: "var(--c-no-text)" }}>
          {t("budget.overWarn", { amount: money(over, locale) })}
        </p>
      )}
    </section>
  );
}
