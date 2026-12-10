/**
 * อ่านรายชื่อพนักงานจาก Contact API ของ Lark/Feishu — ใช้ได้กับทั้งสองแอป
 * (แอปแจ้งเตือน LARK_* และแอป OA Base Reader FEISHU_BASE_*) โดยส่งตัวเรียก API เข้ามา
 *
 * open_id เป็นของ "แต่ละแอป" — open_id จากแอปหนึ่งเอาไปใช้กับอีกแอปไม่ได้
 * จึงไม่เก็บลง users.lark_user_id (ซึ่งเป็นของแอปแจ้งเตือน) แต่จับคู่กันในหน่วยความจำรอบต่อรอบ
 */

export type ApiCall = <T>(
  path: string,
  init?: { method?: string; body?: unknown; query?: Record<string, string> },
) => Promise<T>;

/** อีเมล (ตัวเล็ก) → open_id ของแอปนี้ · Lark จำกัด 50 อีเมลต่อครั้ง */
export async function openIdsByEmail(call: ApiCall, emails: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const list = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  for (let i = 0; i < list.length; i += 50) {
    const data = await call<{ user_list?: { email?: string; user_id?: string }[] }>(
      "/open-apis/contact/v3/users/batch_get_id",
      { method: "POST", query: { user_id_type: "open_id" }, body: { emails: list.slice(i, i + 50) } },
    );
    for (const row of data.user_list ?? []) {
      if (row.email && row.user_id) out.set(row.email.toLowerCase(), row.user_id);
    }
  }
  return out;
}

/** ข้อมูลจากไดเรกทอรีของแต่ละคน: หัวหน้า + แผนกหลัก */
export type DirectoryInfo = {
  /** open_id → open_id ของหัวหน้า ('' = ไม่มีหัวหน้า) · คนที่ไม่ถูกส่งกลับมาจะไม่มี key */
  leaders: Map<string, string>;
  /** open_id → open_department_id ของแผนกหลัก ('' = อยู่ระดับบริษัท ไม่สังกัดแผนก) */
  depts: Map<string, string>;
  /** false = แอปยังไม่ได้สิทธิ์อ่านข้อมูลหัวหน้า (Lark ตัดฟิลด์ทิ้งเงียบ ๆ) */
  fieldSeen: boolean;
  /** false = แอปยังไม่ได้สิทธิ์อ่านแผนกของพนักงาน */
  deptFieldSeen: boolean;
};

type DirUser = {
  open_id?: string;
  leader_user_id?: string;
  department_ids?: string[];
  orders?: { department_id?: string; is_primary_dept?: boolean }[];
};

/** แผนกหลักของคน: ตัวที่ติดธง is_primary_dept ก่อน ไม่งั้นตัวแรก · "0" = รากองค์กร = ไม่สังกัดแผนก */
export function primaryDept(u: DirUser): string {
  const primary = u.orders?.find((o) => o.is_primary_dept && o.department_id)?.department_id;
  const id = primary ?? (u.department_ids ?? []).find(Boolean) ?? "";
  return id === "0" ? "" : id;
}

/** อ่านหัวหน้าและแผนกของพนักงานตาม open_id (ครั้งละ 50 คน) */
export async function directoryOf(call: ApiCall, openIds: string[]): Promise<DirectoryInfo> {
  const leaders = new Map<string, string>();
  const depts = new Map<string, string>();
  let fieldSeen = false;
  let deptFieldSeen = false;
  for (let i = 0; i < openIds.length; i += 50) {
    const qs = new URLSearchParams();
    qs.set("user_id_type", "open_id");
    qs.set("department_id_type", "open_department_id");
    for (const id of openIds.slice(i, i + 50)) qs.append("user_ids", id);
    const data = await call<{ items?: DirUser[] }>(`/open-apis/contact/v3/users/batch?${qs.toString()}`);
    for (const row of data.items ?? []) {
      if (!row.open_id) continue;
      if (row.leader_user_id !== undefined) fieldSeen = true;
      leaders.set(row.open_id, row.leader_user_id ?? "");
      if (row.department_ids !== undefined) {
        deptFieldSeen = true;
        depts.set(row.open_id, primaryDept(row));
      }
    }
  }
  return { leaders, depts, fieldSeen, deptFieldSeen };
}

/** open_department_id → ชื่อแผนก · แผนกที่อ่านไม่ได้ (ไม่มีสิทธิ์/ถูกลบ) จะไม่มี key */
export async function departmentNames(call: ApiCall, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const list = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < list.length; i += 50) {
    const qs = new URLSearchParams();
    qs.set("department_id_type", "open_department_id");
    for (const id of list.slice(i, i + 50)) qs.append("department_ids", id);
    const data = await call<{ items?: { open_department_id?: string; department_id?: string; name?: string }[] }>(
      `/open-apis/contact/v3/departments/batch?${qs.toString()}`,
    );
    for (const d of data.items ?? []) {
      const id = d.open_department_id || d.department_id;
      const name = (d.name ?? "").trim();
      if (id && name) out.set(id, name);
    }
  }
  return out;
}
