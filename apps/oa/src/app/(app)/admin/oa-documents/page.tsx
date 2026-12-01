import { requireMenuAccess } from "@/lib/auth";
import { PageShell, PageTitle, SectionCard } from "@/components/layout-bits";
import { oaForms, oaTotal, oaExportReady, oaDepts, oaLastAutoSync } from "@/lib/oa-export/sync";
import { getLocale } from "@/lib/i18n/server";
import { OAUI, tri } from "@/lib/oa-export/labels";
import OaDocsView from "./OaDocsView";

export const dynamic = "force-dynamic";

type SP = { status?: string; dept?: string; form?: string; node?: string; files?: string; from?: string; to?: string };

export default async function OaDocumentsPage({ searchParams }: { searchParams: Promise<SP> }) {
  await requireMenuAccess("oaDocuments");
  const sp = await searchParams;
  const locale = await getLocale();
  const [forms, total, depts, lastAuto] = await Promise.all([oaForms().catch(() => []), oaTotal().catch(() => 0), oaDepts().catch(() => []), oaLastAutoSync().catch(() => null)]);
  const ready = oaExportReady();
  // ตั้งไว้ทุกชั่วโมง — ขาดเกิน 2 ชม. ถือว่าตัวตั้งเวลาหยุด (คำนวณฝั่งเซิร์ฟเวอร์ กัน hydration ไม่ตรง)
  const lastAutoMs = lastAuto ? Date.parse(lastAuto) : NaN;
  const auto = Number.isFinite(lastAutoMs)
    ? { at: new Date(lastAutoMs + 7 * 3600_000).toISOString().replace(/^\d{4}-(\d\d)-(\d\d)T(\d\d:\d\d).*$/, "$2/$1 $3"), stale: Date.now() - lastAutoMs > 2 * 3600_000 }
    : null;

  return (
    <PageShell>
      <PageTitle
        title={tri(OAUI.pageTitle, locale)}
        subtitle={tri(OAUI.pageSubtitle, locale)}
      />
      <SectionCard title={`${tri(OAUI.formsSynced, locale)} ${total.toLocaleString()} ${tri(OAUI.docs, locale)}`}>
        <OaDocsView ready={ready} total={total} forms={forms} depts={depts} initial={sp} auto={auto} />
      </SectionCard>
    </PageShell>
  );
}
