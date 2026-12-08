"use client";

import { useActionState, useState } from "react";
import { bulkApproveAction, type ActionState } from "@/lib/actions";
import { SubmitButton } from "@/components/ui";
import { useT } from "@/components/I18nProvider";
import { IconAlert, IconCheckCircle } from "@/components/icons";

const initial: ActionState = {};

export type BulkItem = {
  id: number;
  doc_no: string;
  title: string;
  requester_name: string;
  amount: string;
};

/**
 * อนุมัติหลายใบในครั้งเดียว — วางไว้เหนือรายการแท็บ "รอฉันอนุมัติ"
 *
 * ซ่อนไว้หลังปุ่มก่อน ไม่โชว์ช่องติ๊กในตารางตลอดเวลา — คนส่วนใหญ่ยังเปิดอ่านทีละใบ
 * และการอนุมัติย้อนคืนไม่ได้ จึงให้เปิดแผง → ติ๊ก → กดยืนยัน ที่บอกจำนวนใบชัดเจน
 * สิทธิ์จริงตรวจที่ bulkApproveAction ฝั่งเซิร์ฟเวอร์ ไม่ได้เชื่อรายการในหน้านี้
 */
export default function BulkApprove({ items }: { items: BulkItem[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [state, action] = useActionState(bulkApproveAction, initial);

  const all = picked.size === items.length && items.length > 0;
  const toggle = (id: number) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="btn btn-soft px-3 py-1.5 text-sm" onClick={() => setOpen(true)}>
          {t("bulk.open")}
        </button>
        {state.ok && (
          <p className="flex items-center gap-1.5 text-sm text-ok">
            <IconCheckCircle className="h-4 w-4" /> {state.ok}
          </p>
        )}
      </div>
    );
  }

  return (
    <form
      action={async (fd) => {
        await action(fd);
        setPicked(new Set());
      }}
      className="space-y-3 rounded-2xl bg-surface-2 p-4 ring-1 ring-border"
    >
      <p className="text-sm text-text-soft">{t("bulk.hint")}</p>

      <label className="flex items-center gap-2 text-sm font-medium text-text">
        <input
          type="checkbox"
          checked={all}
          onChange={() => setPicked(all ? new Set() : new Set(items.map((i) => i.id)))}
        />
        {t("bulk.selectAll")}
        <span className="text-xs font-normal text-muted">{t("bulk.selected", { n: picked.size })}</span>
      </label>

      <ul className="max-h-72 divide-y divide-border overflow-auto rounded-xl bg-surface ring-1 ring-border">
        {items.map((i) => (
          <li key={i.id}>
            <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-surface-2">
              <input
                type="checkbox"
                name="request_id"
                value={i.id}
                checked={picked.has(i.id)}
                onChange={() => toggle(i.id)}
              />
              <span className="shrink-0 font-mono text-[13px] text-primary-text">{i.doc_no}</span>
              <span className="min-w-0 flex-1 truncate text-text" title={i.title}>{i.title}</span>
              <span className="hidden shrink-0 truncate text-xs text-muted sm:inline">{i.requester_name}</span>
              {i.amount && <span className="shrink-0 tabular-nums text-text-soft">{i.amount}</span>}
            </label>
          </li>
        ))}
      </ul>

      <textarea name="comment" rows={2} className="input text-sm" placeholder={t("bulk.comment")} />

      {state.error && (
        <p className="flex items-start gap-1.5 text-sm text-no">
          <IconAlert className="mt-0.5 h-4 w-4 shrink-0" /> {state.error}
        </p>
      )}
      {state.ok && (
        <p className="flex items-start gap-1.5 text-sm text-ok">
          <IconCheckCircle className="mt-0.5 h-4 w-4 shrink-0" /> {state.ok}
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <SubmitButton
          className="btn-success px-4 py-1.5 text-sm"
          pendingText={t("common.saving")}
          disabled={picked.size === 0}
        >
          {t("bulk.confirm", { n: picked.size })}
        </SubmitButton>
        <button type="button" className="btn btn-ghost px-4 py-1.5 text-sm" onClick={() => setOpen(false)}>
          {t("bulk.close")}
        </button>
      </div>
    </form>
  );
}
