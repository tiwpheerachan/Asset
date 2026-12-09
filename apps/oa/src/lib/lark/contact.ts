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

/**
 * open_id → open_id ของหัวหน้าโดยตรง ('' = ไม่มีหัวหน้า) · คนที่ไม่ถูกส่งกลับมาจะไม่มี key
 * fieldSeen = false แปลว่าแอปยังไม่ได้สิทธิ์อ่านข้อมูลหัวหน้า (Lark ตัดฟิลด์ทิ้งเงียบ ๆ)
 */
export async function leadersOf(
  call: ApiCall,
  openIds: string[],
): Promise<{ leaders: Map<string, string>; fieldSeen: boolean }> {
  const leaders = new Map<string, string>();
  let fieldSeen = false;
  for (let i = 0; i < openIds.length; i += 50) {
    const qs = new URLSearchParams();
    qs.set("user_id_type", "open_id");
    for (const id of openIds.slice(i, i + 50)) qs.append("user_ids", id);
    const data = await call<{ items?: { open_id?: string; leader_user_id?: string }[] }>(
      `/open-apis/contact/v3/users/batch?${qs.toString()}`,
    );
    for (const row of data.items ?? []) {
      if (!row.open_id) continue;
      if (row.leader_user_id !== undefined) fieldSeen = true;
      leaders.set(row.open_id, row.leader_user_id ?? "");
    }
  }
  return { leaders, fieldSeen };
}
