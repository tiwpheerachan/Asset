import Link from "next/link";
import { requireSuperAdmin } from "@/lib/auth";
import { listAllUsers, fillMissingAvatarsFromDirectory } from "@/lib/queries";
import { updateUserAccessAction, addUserFromDirectoryAction, bulkUpdateUsersAction, syncManagersAction } from "@/lib/actions";
import ManagerSyncButton from "@/components/ManagerSyncButton";
import { lastManagerSync, managerSyncSource, SOURCE_LABEL } from "@/lib/manager-sync-run";
import { rolesAreLocal } from "@/lib/sso/config";
import { PageShell, PageTitle, SectionCard, EmptyState } from "@/components/layout-bits";
import AddUserPicker from "@/components/AddUserPicker";
import BulkUserActions from "@/components/BulkUserActions";
import { Avatar } from "@/components/ui";
import { ROLES, JOB_ROLES } from "@/lib/types";
import { getT } from "@/lib/i18n/server";

export const dynamic = "force-dynamic";

/**
 * จัดการสิทธิ์ผู้ใช้ (แอดมิน) — โหมด "แอปคุมสิทธิ์เอง"
 * ทุกคนที่ล็อกอินผ่านระบบกลางเข้าได้ + ส่งคำขอพื้นฐาน · แอดมินปรับบทบาท/ตำแหน่งงานที่นี่
 */
export default async function UsersAdminPage({
  searchParams,
}: {
  searchParams: Promise<{ ok?: string; err?: string }>;
}) {
  await requireSuperAdmin();
  const t = await getT();
  const sp = await searchParams;
  const users = await listAllUsers();
  await fillMissingAvatarsFromDirectory(users); // เติมรูปจากไดเรกทอรีให้คนที่ SSO ไม่ส่งรูปมา
  const canEdit = rolesAreLocal();
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  const lastSync = await lastManagerSync();
  const syncSource = managerSyncSource();

  const flash =
    sp.ok === "added" ? { tone: "ok", msg: t("users.flash.added") }
    : sp.ok ? { tone: "ok", msg: t("users.flash.ok") }
    : sp.err === "self" ? { tone: "err", msg: t("users.flash.self") }
    : sp.err === "central" ? { tone: "err", msg: t("users.flash.central") }
    : sp.err ? { tone: "err", msg: t("users.flash.bad") }
    : null;

  return (
    <PageShell>
      <div className="space-y-5">
        <PageTitle title={t("users.title")} subtitle={t("users.subtitle")} />

        {flash && (
          <div className={`rounded-lg px-4 py-3 text-sm ring-1 ring-inset ${
            flash.tone === "ok"
              ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
              : "bg-rose-50 text-rose-700 ring-rose-200"
          }`}>
            {flash.msg}
          </div>
        )}

        {!canEdit && (
          <div className="rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900 ring-1 ring-inset ring-amber-200">
            {t("users.centralLocked")}
          </div>
        )}

        {canEdit && (
          <SectionCard title={t("users.add.title")} hint={t("users.add.hint")}>
            <AddUserPicker
              action={addUserFromDirectoryAction}
              roleOptions={ROLES.map((r) => ({ value: r, label: t(`role.${r}`) }))}
              labels={{
                heading: t("users.add.search"),
                placeholder: t("users.add.placeholder"),
                searching: t("users.add.searching"),
                noResult: t("users.add.noResult"),
                tooShort: t("users.add.tooShort"),
                notConfigured: t("users.add.notConfigured"),
                failed: t("users.add.failed"),
                stale: t("users.add.stale"),
                role: t("users.col.role"),
                add: t("users.add.btn"),
                picked: t("users.add.picked"),
              }}
            />
          </SectionCard>
        )}

        {canEdit && users.length > 0 && (
          <BulkUserActions
            users={users.map((u) => ({ id: u.id, name: u.name, email: u.email, avatar_url: u.avatar_url }))}
            action={bulkUpdateUsersAction}
          />
        )}

        <SectionCard title={t("users.mgr.title")} hint={t("users.mgr.hint")}>
          {syncSource ? (
            <div className="space-y-2">
              <p className="text-[11px] text-muted">{t("users.mgr.source")}: {SOURCE_LABEL[syncSource]}</p>
              <ManagerSyncButton action={syncManagersAction} label={t("users.mgr.sync")} busyLabel={t("users.mgr.syncing")} />
              {lastSync && (
                <p className="text-[11px] text-muted">
                  {t("users.mgr.last")}: {new Date(lastSync.at).toLocaleString("th-TH", { timeZone: "Asia/Bangkok" })}
                  {lastSync.ok ? "" : ` · ${lastSync.error}`}
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted">{t("users.mgr.noLark")}</p>
          )}
        </SectionCard>

        <SectionCard title={t("users.cardTitle")} hint={t("users.cardHint", { n: String(users.length) })}>
          {users.length === 0 ? (
            <EmptyState>{t("users.empty")}</EmptyState>
          ) : (
            <div className="table-wrap overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="table-head">
                  <tr>
                    <th scope="col">{t("users.col.user")}</th>
                    <th scope="col">{t("users.col.dept")}</th>
                    <th scope="col">{t("users.col.manager")}</th>
                    <th scope="col">{t("users.col.role")}</th>
                    <th scope="col">{t("users.col.jobRole")}</th>
                    <th scope="col">{t("users.col.status")}</th>
                    <th scope="col">{t("users.col.login")}</th>
                    <th scope="col" className="text-right">{t("users.col.save")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {users.map((u) => (
                    <tr key={u.id} className="row-hover align-middle">
                      <td className="px-3 py-2">
                        <Link href={`/admin/users/${u.id}`} className="flex items-center gap-2.5 hover:opacity-80">
                          <Avatar name={u.name} size={34} src={u.avatar_url || undefined} />
                          <div className="min-w-0">
                            <div className="truncate font-medium text-text hover:underline">{u.name}</div>
                            <div className="truncate text-[11px] text-muted">{u.email}</div>
                          </div>
                        </Link>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-text-soft">
                        {u.department || <span className="text-muted">—</span>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-text-soft">
                        {u.manager_id ? (
                          <span>
                            {nameById.get(u.manager_id) ?? "—"}
                            {u.manager_source === "MANUAL" && (
                              <span className="ml-1 text-[11px] text-muted">({t("users.mgr.manual")})</span>
                            )}
                          </span>
                        ) : (
                          <span className="text-muted">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <form id={`f-${u.id}`} action={updateUserAccessAction} className="contents">
                          <input type="hidden" name="user_id" value={u.id} />
                          <select name="role" defaultValue={u.role} disabled={!canEdit} className="bar-field w-32">
                            {ROLES.map((r) => (
                              <option key={r} value={r}>{t(`role.${r}`)}</option>
                            ))}
                          </select>
                        </form>
                      </td>
                      <td className="px-3 py-2">
                        <select form={`f-${u.id}`} name="job_role" defaultValue={u.job_role} disabled={!canEdit}
                                className="bar-field w-44">
                          {JOB_ROLES.map((jr) => (
                            <option key={jr} value={jr}>{t(`jobRole.${jr}`)}</option>
                          ))}
                        </select>
                      </td>
                      <td className="px-3 py-2">
                        <select form={`f-${u.id}`} name="active" defaultValue={u.active ? "1" : "0"} disabled={!canEdit}
                                className="bar-field w-28">
                          <option value="1">{t("users.active")}</option>
                          <option value="0">{t("users.inactive")}</option>
                        </select>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {u.sso_sub ? (
                          <span className="badge tone-primary">{t("users.linkedSso")}</span>
                        ) : (
                          <span className="badge bg-surface text-text-soft ring-border-strong">{t("users.linkedLocal")}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <button form={`f-${u.id}`} type="submit" disabled={!canEdit}
                                className="btn-primary h-9 min-h-0 px-3 text-[13px] disabled:opacity-40">
                          {t("users.save")}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>

        <p className="text-xs text-muted">{t("users.note")}</p>
      </div>
    </PageShell>
  );
}
