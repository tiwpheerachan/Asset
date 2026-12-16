import { requireAdmin } from "@/lib/auth";
import { PageShell, PageTitle } from "@/components/layout-bits";
import { aiCheckRows, aiCheckCounts } from "@/lib/oa-export/ai-check";
import { aiModel, fullMode, TRIAL_FILES } from "@/lib/oa-export/ai-read";

export const dynamic = "force-dynamic";

const STATUS: Record<string, string> = { done: "อ่านแล้ว", error: "ไม่สำเร็จ", pending: "รออ่าน", skip: "ไม่ต้องอ่าน", none: "ยังไม่ดาวน์โหลด" };
const n = (v: unknown) => (typeof v === "number" ? v.toLocaleString("th-TH", { maximumFractionDigits: 2 }) : v == null || v === "" ? "—" : String(v));

/** หน้าตรวจผล AI อ่านไฟล์แนบ (แอดมิน) — ไฟล์ล่าสุดที่อ่าน + ยอดในฟอร์มเทียบยอดที่ AI อ่าน */
export default async function AiCheckPage() {
  await requireAdmin();
  const [rows, counts] = await Promise.all([aiCheckRows(100), aiCheckCounts()]);
  return (
    <PageShell>
      <PageTitle
        title="ตรวจผล AI อ่านไฟล์แนบ"
        subtitle={`รุ่น ${aiModel()} · ${fullMode() ? "อ่านเต็ม" : `โหมดทดลอง (อ่านรวม ${TRIAL_FILES} ไฟล์ · เปิดเต็มด้วย OA_AI_READ_FULL=true)`}`}
      />
      <div className="mb-4 flex flex-wrap gap-2 text-xs">
        {Object.entries(counts).map(([s, c]) => (
          <span key={s} className="rounded-full bg-gray-100 px-3 py-1 text-gray-700">{STATUS[s] ?? s}: <b>{c.toLocaleString()}</b></span>
        ))}
      </div>
      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="min-w-full text-xs" data-testid="ai-check">
          <thead className="bg-gray-50 text-left text-gray-500">
            <tr>
              {["เลขที่ OA", "ฟอร์ม", "ไฟล์", "ยอดในฟอร์ม", "AI: ยอดรวม", "AI: ภาษี", "AI: ผู้ขาย", "AI: เลขที่", "AI: วันที่", "AI: ประเภท", "รายการ", "ไม่มั่นใจ / error"].map((h) => (
                <th key={h} scope="col" className="whitespace-nowrap px-3 py-2 font-medium">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const a = (r.ai ?? {}) as Record<string, unknown>;
              const total = typeof a.total === "number" ? a.total : null;
              const diff = total != null && r.form_amount != null && Math.abs(total - r.form_amount) > 0.01;
              return (
                <tr key={r.file_id} className="border-t border-gray-100 align-top">
                  <td className="whitespace-nowrap px-3 py-2 font-mono">{r.serial ?? r.instance_code.slice(0, 8)}</td>
                  <td className="max-w-[10rem] truncate px-3 py-2" title={r.form_name ?? ""}>{r.form_name ?? "—"}</td>
                  <td className="max-w-[12rem] truncate px-3 py-2">
                    <a className="text-indigo-600 hover:underline" href={`/api/oa-files/f${r.file_id}`} target="_blank" rel="noreferrer" title={r.file_name}>{r.file_name}</a>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{n(r.form_amount)}</td>
                  <td className={`whitespace-nowrap px-3 py-2 text-right font-medium ${diff ? "text-amber-600" : ""}`}>{n(total)}{a.currency ? ` ${a.currency}` : ""}</td>
                  <td className="whitespace-nowrap px-3 py-2 text-right">{n(a.tax)}</td>
                  <td className="max-w-[12rem] truncate px-3 py-2" title={String(a.seller ?? "")}>{n(a.seller)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{n(a.doc_no)}</td>
                  <td className="whitespace-nowrap px-3 py-2">{n(a.doc_date)}</td>
                  <td className="max-w-[10rem] truncate px-3 py-2" title={String(a.doc_type ?? "")}>{n(a.doc_type)}</td>
                  <td className="px-3 py-2 text-right">{Array.isArray(a.items) ? a.items.length : "—"}</td>
                  <td className="max-w-[14rem] px-3 py-2 text-amber-700">
                    {r.ai_status === "error" ? <span className="text-red-600">{r.ai_error}</span> : Array.isArray(a.low_confidence) && a.low_confidence.length ? a.low_confidence.join(", ") : ""}
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr><td colSpan={12} className="px-3 py-6 text-center text-gray-400">ยังไม่มีไฟล์ที่ AI อ่าน</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-gray-400">ตัวเลขสีส้ม = ยอดที่ AI อ่านไม่ตรงกับยอดในฟอร์ม (อาจเป็นไฟล์สลิป/ใบประกอบ ไม่ใช่ใบหลัก) · แสดง 100 ไฟล์ล่าสุด</p>
    </PageShell>
  );
}
