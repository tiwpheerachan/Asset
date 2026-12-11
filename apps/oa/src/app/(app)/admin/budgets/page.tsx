import Link from "next/link";
import { requireMenuAccess } from "@/lib/auth";
import { listBudgetOverview } from "@/lib/budget";
import { bangkokYear } from "@/lib/budget-calc";
import { getLocale, getT } from "@/lib/i18n/server";
import { money } from "@/lib/format";
import { EmptyState, PageShell, PageTitle, SectionCard, StatTile } from "@/components/layout-bits";
import { IconTypeMoney } from "@/components/icons";
import BudgetInput from "./BudgetInput";

export const dynamic = "force-dynamic";

/**
 * งบประมาณรายแผนก — ตั้งงบรายปี และดูว่าแต่ละแผนกใช้ไป/จองไว้/เหลือเท่าไร
 * ยอดนับเฉพาะคำขอจากฟอร์มที่ติ๊ก "นับเข้างบแผนก" ในหน้าตั้งค่าฟอร์ม
 */
export default async function BudgetsPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string }>;
}) {
  await requireMenuAccess("budgets");
  const t = await getT();
  const locale = await getLocale();
  const thisYear = bangkokYear();
  const asked = Number((await searchParams).year);
  const year = Number.isInteger(asked) && asked >= 2000 && asked <= 2100 ? asked : thisYear;

  const rows = await listBudgetOverview(year);
  const set = rows.filter((r) => r.budget !== null);
  const total = set.reduce((s, r) => s + (r.budget ?? 0), 0);
  const committed = set.reduce((s, r) => s + r.committed, 0);
  const overCount = set.filter((r) => (r.remaining ?? 0) < 0).length;

  return (
    <PageShell>
      <div className="space-y-5">
        <PageTitle
          icon={<IconTypeMoney className="h-5 w-5" />}
          title={t("budget.title")}
          subtitle={t("budget.subtitle")}
          actions={
            <nav className="flex items-center gap-1" aria-label={t("budget.year")}>
              <Link className="btn btn-soft h-9 px-3 text-sm" href={`/admin/budgets?year=${year - 1}`}>‹ {year - 1}</Link>
              <span className="px-3 text-sm font-semibold tabular-nums" aria-current="page">{t("budget.yearLabel", { year: String(year) })}</span>
              <Link className="btn btn-soft h-9 px-3 text-sm" href={`/admin/budgets?year=${year + 1}`}>{year + 1} ›</Link>
            </nav>
          }
        />

        <div className="grid gap-3 sm:grid-cols-3">
          <StatTile label={t("budget.totalBudget")} value={money(total, locale)} hint={t("budget.deptCount", { n: String(set.length) })} />
          <StatTile label={t("budget.committed")} value={money(committed, locale)} hint={t("budget.committedHint")} />
          <StatTile label={t("budget.overDepts")} value={overCount} dim={!overCount} accent="rose" />
        </div>

        <SectionCard title={t("budget.byDept")} hint={t("budget.byDeptHint")}>
          {rows.length === 0 ? (
            <EmptyState>{t("budget.noDepts")}</EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="w-full text-sm">
                <thead className="table-head">
                  <tr>
                    <th scope="col" className="px-4 py-2 text-left">{t("budget.dept")}</th>
                    <th scope="col" className="px-4 py-2 text-right">{t("budget.used")}</th>
                    <th scope="col" className="px-4 py-2 text-right">{t("budget.reserved")}</th>
                    <th scope="col" className="px-4 py-2 text-right">{t("budget.remaining")}</th>
                    <th scope="col" className="px-4 py-2 text-right">{t("budget.amount")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {rows.map((r) => {
                    const over = r.remaining !== null && r.remaining < 0;
                    return (
                      <tr key={r.department_id}>
                        <td className="px-4 py-2.5">
                          {r.name}
                          {!r.active && <span className="badge tone-neutral ml-2">{t("budget.inactive")}</span>}
                        </td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{money(r.used, locale)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums text-muted">{money(r.reserved, locale)}</td>
                        <td className={`px-4 py-2.5 text-right font-medium tabular-nums ${over ? "text-no" : r.remaining === null ? "text-muted" : "text-ok"}`}>
                          {r.remaining === null ? "—" : money(r.remaining, locale)}
                        </td>
                        <td className="px-4 py-2">
                          <BudgetInput deptId={r.department_id} deptName={r.name} year={year} amount={r.budget} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>
    </PageShell>
  );
}
