"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

/** ปุ่มดึงหัวหน้าจาก Lark/Feishu ทั้งบริษัท แล้วแสดงสรุปผลใต้ปุ่ม */
export default function ManagerSyncButton({
  action, label, busyLabel,
}: {
  action: () => Promise<{ ok?: string; error?: string }>;
  label: string;
  busyLabel: string;
}) {
  const [pending, start] = useTransition();
  const [res, setRes] = useState<{ ok?: string; error?: string } | null>(null);
  const router = useRouter();

  return (
    <div className="space-y-2">
      <button
        type="button"
        disabled={pending}
        className="btn-primary h-10 px-5 disabled:opacity-60"
        onClick={() =>
          start(async () => {
            try {
              setRes(await action());
            } catch (e) {
              setRes({ error: (e as Error).message });
            }
            router.refresh();
          })
        }
      >
        {pending ? busyLabel : label}
      </button>
      {res && (
        <div
          role={res.error ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-sm ${res.error ? "bg-no/10 text-no" : "bg-ok/10 text-ok"}`}
        >
          {res.error ?? res.ok}
        </div>
      )}
    </div>
  );
}
