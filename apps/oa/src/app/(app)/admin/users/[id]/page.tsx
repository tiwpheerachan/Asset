import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSuperAdmin } from "@/lib/auth";
import { getUser, getUserActivity, fillMissingAvatarsFromDirectory, listActiveUsers, listDepartments } from "@/lib/queries";
import {
  updateUserMenuAccessAction, updateUserDataScopeAction, setUserManagerAction, setUserDepartmentAction,
} from "@/lib/actions";
import { managerSyncSource } from "@/lib/manager-sync-run";
import { rolesAreLocal } from "@/lib/sso/config";
import { PageShell, PageTitle, SectionCard } from "@/components/layout-bits";
import { Avatar } from "@/components/ui";
import MenuAccessForm from "@/components/MenuAccessForm";
import { ROLE_LABEL } from "@/lib/types";
import { parseMenuAccess, roleDefaultMenuKeys } from "@/lib/menu-access";

export const dynamic = "force-dynamic";

const STATUS_TH: Record<string, string> = {
  DRAFT: "ร่าง", PENDING: "รออนุมัติ", PRELIM_APPROVED: "อนุมัติเบื้องต้น",
  APPROVED: "อนุมัติแล้ว", REJECTED: "ไม่อนุมัติ", RETURNED: "ตีกลับ", CANCELLED: "ยกเลิก",
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="text-[11px] text-muted">{label}</div>
      <div className="text-sm text-text">{children}</div>
    </div>
  );
}

export default async function UserProfilePage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ ok?: string; err?: string }>;
}) {
  await requireSuperAdmin();
  const { id } = await params;
  const uid = Number(id);
  if (!Number.isInteger(uid) || uid <= 0) notFound();

  const user = await getUser(uid);
  if (!user) notFound();
  await fillMissingAvatarsFromDirectory([user]);

  const activity = await getUserActivity(uid);
  const people = await listActiveUsers();
  const manager = user.manager_id ? people.find((p) => p.id === user.manager_id) ?? null : null;
  const reports = people.filter((p) => p.manager_id === uid);
  const mgrSource = user.manager_source ?? "";
  const deptSource = user.department_source ?? "";
  const departments = (await listDepartments()).filter((d) => d.active || d.id === user.department_id);
  const lark = managerSyncSource() !== null;
  const canEdit = rolesAreLocal();
  const explicit = parseMenuAccess(user.menu_access);
  const initialKeys = explicit ?? roleDefaultMenuKeys(user.role);
  const sp = await searchParams;

  const flash =
    sp.ok === "perm" ? { tone: "ok", msg: "บันทึกสิทธิ์เมนูแล้ว" }
    : sp.ok === "scope" ? { tone: "ok", msg: "บันทึกขอบเขตข้อมูลแล้ว" }
    : sp.ok === "mgr" ? { tone: "ok", msg: "บันทึกหัวหน้าแล้ว (ตั้งเอง — การดึงจาก Lark จะไม่ทับ)" }
    : sp.ok === "mgrlark" ? { tone: "ok", msg: "เปลี่ยนกลับมาใช้หัวหน้าตาม Lark และดึงข้อมูลล่าสุดแล้ว" }
    : sp.ok === "mgrunlock" ? { tone: "ok", msg: "เปลี่ยนกลับมาใช้หัวหน้าตาม Lark แล้ว — จะอัปเดตในรอบดึงข้อมูลถัดไป" }
    : sp.ok === "dept" ? { tone: "ok", msg: "บันทึกแผนกแล้ว (ตั้งเอง — การดึงจาก Lark/Feishu จะไม่ทับ)" }
    : sp.ok === "deptlark" ? { tone: "ok", msg: "เปลี่ยนกลับมาใช้แผนกตาม Lark/Feishu และดึงข้อมูลล่าสุดแล้ว" }
    : sp.ok === "deptunlock" ? { tone: "ok", msg: "เปลี่ยนกลับมาใช้แผนกตาม Lark/Feishu แล้ว — จะอัปเดตในรอบดึงข้อมูลถัดไป" }
    : sp.err === "dept" ? { tone: "err", msg: "เลือกแผนกไม่ถูกต้อง (ต้องเป็นแผนกที่ยังใช้งานอยู่)" }
    : sp.err === "mgr" ? { tone: "err", msg: "เลือกหัวหน้าไม่ถูกต้อง (ต้องเป็นผู้ใช้ที่ยังใช้งานอยู่)" }
    : sp.err === "mgrcycle" ? { tone: "err", msg: "ตั้งไม่ได้: คนที่เลือกเป็นลูกน้องของคนนี้อยู่แล้ว สายบังคับบัญชาจะวนเป็นวงกลม" }
    : sp.err === "self" ? { tone: "err", msg: "ปรับสิทธิ์ตัวเองไม่ได้: ต้องคงเมนู “ผู้ใช้และสิทธิ์” ไว้เสมอ" }
    : sp.err ? { tone: "err", msg: "บันทึกไม่สำเร็จ" }
    : null;

  // ค่าเริ่มต้นตามบทบาท (ไว้โชว์ว่า "ตามบทบาท" แปลว่าอะไรสำหรับคนนี้)
  const roleScope = user.role === "ADMIN" || user.can_audit === 1 ? "ทั้งบริษัท"
    : user.role === "MANAGER" ? "ทั้งแผนก" : "เฉพาะตัวเอง";
  const scopeOptions: { value: string; label: string; hint: string }[] = [
    { value: "", label: `ตามบทบาท (${roleScope})`, hint: "ปรับอัตโนมัติตาม role" },
    { value: "COMPANY", label: "ทั้งบริษัท", hint: "เห็นเอกสารทุกใบ (สิทธิ์สูงสุด)" },
    { value: "DEPT", label: "ทั้งแผนก", hint: "เห็นของทั้งแผนกตัวเอง + ลูกน้อง" },
    { value: "SELF", label: "เฉพาะตัวเอง", hint: "เห็นเฉพาะของตัวเอง + ที่อยู่ในสายอนุมัติ" },
  ];

  return (
    <PageShell>
      <div className="space-y-5">
        <Link href="/admin/users" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
          ← กลับรายชื่อผู้ใช้
        </Link>
        <PageTitle title={user.name} subtitle={user.email} />

        {flash && (
          <div className={`rounded-lg px-4 py-2 text-sm ${flash.tone === "ok" ? "bg-ok/10 text-ok" : "bg-no/10 text-no"}`}>
            {flash.msg}
          </div>
        )}

        {/* โปรไฟล์ */}
        <SectionCard title="โปรไฟล์">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
            <Avatar name={user.name} size={72} src={user.avatar_url || undefined} />
            <div className="grid flex-1 grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
              <Field label="อีเมล">{user.email}</Field>
              <Field label="แผนก">{user.department || <span className="text-muted">—</span>}</Field>
              <Field label="ตำแหน่ง">{user.position || <span className="text-muted">—</span>}</Field>
              <Field label="บทบาท">{ROLE_LABEL[user.role]}</Field>
              <Field label="การเข้าระบบ">{user.sso_sub ? "ระบบกลาง (SSO)" : "รหัสผ่านในแอป"}</Field>
              <Field label="สถานะ">
                {user.active ? <span className="text-ok">ใช้งาน</span> : <span className="text-muted">ปิดใช้งาน</span>}
              </Field>
            </div>
          </div>
        </SectionCard>

        {/* หัวหน้า — ใช้กับขั้นอนุมัติแบบ "หัวหน้าตามสายบังคับบัญชา" และสิทธิ์เห็นเอกสารของลูกน้อง */}
        <SectionCard
          title="หัวหน้า (สายบังคับบัญชา)"
          hint="ใช้กับขั้นอนุมัติแบบ “หัวหน้าตามสายบังคับบัญชา” และให้หัวหน้าเห็นเอกสารของลูกน้อง"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              {manager ? (
                <div className="flex items-center gap-2">
                  <Avatar name={manager.name} size={32} src={manager.avatar_url || undefined} />
                  <Link href={`/admin/users/${manager.id}`} className="text-sm font-medium text-text hover:underline">
                    {manager.name}
                  </Link>
                </div>
              ) : (
                <span className="text-sm text-muted">ยังไม่มีหัวหน้า</span>
              )}
              <span className="badge bg-surface text-text-soft ring-border-strong">
                {mgrSource === "MANUAL" ? "ตั้งเอง (ล็อกไว้)" : mgrSource === "LARK" ? "จาก Lark" : "ยังไม่ได้ตั้ง"}
              </span>
            </div>

            <form action={setUserManagerAction} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="user_id" value={user.id} />
              <label className="min-w-[16rem] flex-1">
                <span className="mb-1 block text-[11px] text-muted">ตั้งหัวหน้าเอง</span>
                <select name="manager_id" defaultValue={user.manager_id ?? ""} className="bar-field w-full">
                  <option value="">— ไม่มีหัวหน้า —</option>
                  {people.filter((p) => p.id !== user.id).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}{p.department ? ` · ${p.department}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" name="mode" value="manual" className="btn-primary h-10 px-5">บันทึก (ตั้งเอง)</button>
              {mgrSource === "MANUAL" && (
                <button type="submit" name="mode" value="lark" className="btn-ghost h-10 px-4">
                  {lark ? "กลับไปใช้ตาม Lark" : "ปลดล็อก (ใช้ตาม Lark)"}
                </button>
              )}
            </form>

            <div className="text-[11px] text-muted">
              ลูกน้องโดยตรง {reports.length} คน
              {reports.length > 0 && `: ${reports.slice(0, 8).map((r) => r.name).join(", ")}${reports.length > 8 ? " …" : ""}`}
            </div>
          </div>
        </SectionCard>

        {/* แผนก — ใช้กับขั้นอนุมัติที่จำกัด "ในแผนกเดียวกับผู้ยื่น" และขอบเขตการเห็นแบบทั้งแผนก */}
        <SectionCard
          title="แผนก"
          hint="ใช้กับขั้นอนุมัติแบบ “ตำแหน่งงานในแผนกเดียวกับผู้ยื่น” และสิทธิ์เห็นเอกสารทั้งแผนก"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className={`text-sm ${user.department ? "font-medium text-text" : "text-muted"}`}>
                {user.department || "ยังไม่มีแผนก"}
              </span>
              <span className="badge bg-surface text-text-soft ring-border-strong">
                {deptSource === "MANUAL" ? "ตั้งเอง (ล็อกไว้)" : deptSource === "LARK" ? "จาก Lark/Feishu" : "ยังไม่ได้ตั้ง"}
              </span>
            </div>

            <form action={setUserDepartmentAction} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="user_id" value={user.id} />
              <label className="min-w-[16rem] flex-1">
                <span className="mb-1 block text-[11px] text-muted">ตั้งแผนกเอง</span>
                <select name="department_id" defaultValue={user.department_id ?? ""} className="bar-field w-full">
                  <option value="">— ไม่สังกัดแผนก —</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}{d.active ? "" : " (ปิดใช้งาน)"}
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit" name="mode" value="manual" className="btn-primary h-10 px-5">บันทึก (ตั้งเอง)</button>
              {deptSource === "MANUAL" && (
                <button type="submit" name="mode" value="lark" className="btn-ghost h-10 px-4">
                  {lark ? "กลับไปใช้ตาม Lark/Feishu" : "ปลดล็อก (ใช้ตาม Lark/Feishu)"}
                </button>
              )}
            </form>
            {departments.length === 0 && (
              <div className="text-[11px] text-muted">
                ยังไม่มีแผนกในระบบ — เมื่อดึงข้อมูลจาก Lark/Feishu ระบบจะสร้างแผนกให้อัตโนมัติ
              </div>
            )}
          </div>
        </SectionCard>

        {/* ประวัติกิจกรรม */}
        <SectionCard title="ประวัติกิจกรรม" hint={`ยื่น ${activity.submitted} ใบ · ดำเนินการอนุมัติ ${activity.acted} ครั้ง`}>
          {activity.recent.length === 0 ? (
            <div className="py-6 text-center text-sm text-muted">ยังไม่มีคำขอ</div>
          ) : (
            <ul className="divide-y divide-border">
              {activity.recent.map((r) => (
                <li key={r.id} className="flex items-center gap-3 py-2">
                  <Link href={`/requests/${r.id}`} className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-text">{r.title || r.doc_no}</div>
                    <div className="text-[11px] text-muted">{r.doc_no} · {r.created_at?.slice(0, 10)}</div>
                  </Link>
                  <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] text-text-soft">
                    {STATUS_TH[r.status] ?? r.status}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        {/* ขอบเขตการเห็นข้อมูล */}
        <SectionCard
          title="ขอบเขตการเห็นข้อมูล (เอกสาร/คำขอ)"
          hint="คนนี้เห็นเอกสารของใครบ้าง · ค่าเริ่มต้นปรับตามบทบาทให้อัตโนมัติ"
        >
          {canEdit ? (
            <form action={updateUserDataScopeAction} className="space-y-3">
              <input type="hidden" name="user_id" value={user.id} />
              <div className="grid gap-2 sm:grid-cols-2">
                {scopeOptions.map((o) => {
                  const current = (user.data_scope ?? "") === o.value;
                  return (
                    <label
                      key={o.value || "role"}
                      className={`flex cursor-pointer items-start gap-2 rounded-xl border p-3 transition ${current ? "border-primary bg-primary/5" : "border-border hover:bg-surface-2"}`}
                    >
                      <input type="radio" name="data_scope" value={o.value} defaultChecked={current} className="mt-0.5 h-4 w-4 accent-blue-600" />
                      <span>
                        <span className="block text-sm font-medium text-text">{o.label}</span>
                        <span className="block text-[11px] text-muted">{o.hint}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
              <button type="submit" className="btn-primary h-10 px-5">บันทึกขอบเขตข้อมูล</button>
            </form>
          ) : (
            <p className="text-sm text-muted">ระบบกลางคุมสิทธิ์อยู่ — แก้ที่นี่ไม่ได้</p>
          )}
        </SectionCard>

        {/* สิทธิ์เห็นเมนู */}
        <SectionCard
          title="สิทธิ์เห็นเมนู (แท็บที่เข้าถึงได้)"
          hint="กำหนดว่าคนนี้เห็น/เปิดเมนูไหนได้บ้าง · การแก้ไขข้อมูล (จัดการ) ยังต้องเป็นผู้ดูแลระบบ"
        >
          {canEdit ? (
            <MenuAccessForm
              userId={user.id}
              role={user.role}
              initialKeys={initialKeys}
              initialCustom={explicit !== null}
              action={updateUserMenuAccessAction}
            />
          ) : (
            <p className="text-sm text-muted">ระบบกลางคุมสิทธิ์อยู่ — แก้ที่นี่ไม่ได้ (ตั้ง SSO_CENTRAL_ROLES=false เพื่อให้ OA คุมเอง)</p>
          )}
        </SectionCard>
      </div>
    </PageShell>
  );
}
