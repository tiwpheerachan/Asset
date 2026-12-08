"use client";

import { useT } from "@/components/I18nProvider";
import type { FlowNodeFull, User } from "@/lib/types";
import type { Picks } from "@/lib/flow";

/**
 * ช่องให้ผู้จัดทำเลือกผู้อนุมัติเอง — แสดงเฉพาะขั้นที่ผู้ดูแลตั้งเป็น "ผู้จัดทำเลือกเอง"
 * ค่าที่เลือกส่งไปเป็น pick_<node_id> (อ่านที่ parseForm) และอยู่ใน state ของฟอร์ม
 * เพื่อให้ตัวอย่างสายอนุมัติข้าง ๆ อัปเดตทันที
 */
export default function PickApprovers({
  nodes,
  users,
  requesterId,
  picks,
  onChange,
}: {
  nodes: FlowNodeFull[];
  users: User[];
  requesterId: number;
  picks: Picks;
  onChange: (next: Picks) => void;
}) {
  const t = useT();
  if (nodes.length === 0) return null;
  const nameOf = (id: number) => users.find((u) => u.id === id)?.name ?? `#${id}`;

  return (
    <section className="card space-y-4">
      <div>
        <h2 className="h-sect">{t("pick.title")}</h2>
        <p className="text-sm text-muted">{t("pick.hint")}</p>
      </div>
      {nodes.map((n) => {
        const chosen = picks[String(n.id)] ?? [];
        const set = (ids: number[]) => onChange({ ...picks, [String(n.id)]: ids });
        return (
          <div key={n.id} className="space-y-2">
            <div className="text-sm font-medium text-text">
              {n.name || t("pick.step")}
              {n.kind === "APPROVE" && <span className="ml-1 text-no">*</span>}
            </div>
            {chosen.length > 0 && (
              <ul className="flex flex-wrap gap-1.5">
                {chosen.map((id) => (
                  <li key={id} className="badge bg-surface text-text-soft ring-border-strong">
                    {nameOf(id)}
                    <button type="button" className="ml-1 text-muted hover:text-no"
                            aria-label={t("common.delete")} onClick={() => set(chosen.filter((x) => x !== id))}>
                      ×
                    </button>
                    <input type="hidden" name={`pick_${n.id}`} value={id} />
                  </li>
                ))}
              </ul>
            )}
            <select
              className="input"
              value=""
              aria-label={t("pick.add")}
              onChange={(e) => {
                const id = Number(e.target.value);
                if (id && !chosen.includes(id)) set([...chosen, id]);
              }}
            >
              <option value="">{t("pick.add")}</option>
              {users
                .filter((u) => u.active && u.id !== requesterId && !chosen.includes(u.id))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}{u.department ? ` — ${u.department}` : ""}
                  </option>
                ))}
            </select>
          </div>
        );
      })}
    </section>
  );
}
