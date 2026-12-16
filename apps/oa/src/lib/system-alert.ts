import "server-only";
import { db } from "./db";
import { mailReady, sendMail } from "./mail";
import { larkReady } from "./lark/config";
import { resolveLarkIds, sendCard } from "./lark/client";
import { centralNotifyReady, sendViaCentral } from "./lark/notify";
import type { User } from "./types";

/**
 * แจ้งแอดมินเมื่องานเบื้องหลังล้มเหลว
 *
 * ที่มา: งานที่ระบบทำเองตามเวลา (สำรองข้อมูล · ดึงหัวหน้า/แผนกจาก Lark · ซิงก์ OA ·
 * ส่งแจ้งเตือน · ตรวจงานค้าง) เดิมพังแล้วเขียนแค่ลง log ของเซิร์ฟเวอร์ ซึ่งไม่มีใครเปิดดู
 * กว่าจะรู้ก็ตอนผู้ใช้มาบ่นว่าไม่ได้รับแจ้งเตือน หรือตอนต้องกู้ข้อมูลแล้วพบว่าไม่มีสำเนา
 *
 * กติกากันแจ้งรัว (ต่อแหล่ง):
 *   - พังครั้งแรก (หรือพังหลังจากเคยกลับมาปกติ) → แจ้งทันที
 *   - ยังพังต่อเนื่อง → แจ้งซ้ำได้ไม่เกินวันละครั้ง
 *   - กลับมาปกติหลังจากที่แจ้งไปแล้ว → แจ้งว่าหายแล้ว
 *
 * การแจ้งเตือนต้องไม่ทำให้งานหลักพังเพิ่ม — ทุก error ของการส่งถูกกลืนแล้วเขียน log
 */

export type AlertSource = "backup" | "manager-sync" | "oa-sync" | "feishu-sync" | "onebook" | "ai-read" | "notify" | "reminder";

const LABEL: Record<AlertSource, string> = {
  backup: "สำรองข้อมูลอัตโนมัติ",
  "manager-sync": "ดึงหัวหน้า/แผนกจาก Lark",
  "oa-sync": "ซิงก์เอกสาร OA (Feishu)",
  "feishu-sync": "ดึงเอกสาร OA จาก Feishu โดยตรง",
  onebook: "ส่งเอกสาร OA ที่อนุมัติแล้วเข้า ONEBOOK",
  "ai-read": "AI อ่านไฟล์แนบเอกสาร OA (Gemini)",
  notify: "ส่งแจ้งเตือนถึงผู้ใช้ (Lark/อีเมล)",
  reminder: "ตรวจงานค้างและทวงงาน",
};

/** แจ้งซ้ำได้ทุกกี่ชั่วโมงถ้ายังพังอยู่ */
const REPEAT_HOURS = 24;

type Row = {
  source: string;
  status: "OK" | "FAILING";
  message: string;
  fail_count: number;
  first_failed_at: string | null;
  notified_at: string | null;
};

const nowText = () => new Date().toISOString();

/** ตัดสินว่าต้องส่งแจ้งเตือนรอบนี้ไหม (ฟังก์ชันล้วน แยกไว้ให้เทสต์ได้) */
export function shouldNotifyFailure(prev: Pick<Row, "status" | "notified_at"> | null, now = Date.now()): boolean {
  if (!prev || prev.status === "OK" || !prev.notified_at) return true;
  return now - Date.parse(prev.notified_at) >= REPEAT_HOURS * 3600_000;
}

async function getRow(source: AlertSource): Promise<Row | null> {
  return ((await db.prepare("SELECT * FROM system_alerts WHERE source = ?").get(source)) as Row) ?? null;
}

/** งานนี้ล้มเหลว — บันทึก และแจ้งแอดมินถ้าถึงเวลา */
export async function reportFailure(source: AlertSource, error: unknown): Promise<void> {
  try {
    const message = (error instanceof Error ? error.message : String(error ?? "")).slice(0, 500) || "ไม่ทราบสาเหตุ";
    const prev = await getRow(source);
    const notify = shouldNotifyFailure(prev);
    const now = nowText();
    const firstAt = prev && prev.status === "FAILING" ? prev.first_failed_at ?? now : now;
    const count = prev && prev.status === "FAILING" ? prev.fail_count + 1 : 1;

    await db
      .prepare(
        `INSERT INTO system_alerts (source, status, message, fail_count, first_failed_at, last_failed_at, notified_at, resolved_at)
         VALUES (?, 'FAILING', ?, ?, ?, ?, ?, NULL)
         ON CONFLICT (source) DO UPDATE SET status='FAILING', message=EXCLUDED.message, fail_count=EXCLUDED.fail_count,
           first_failed_at=EXCLUDED.first_failed_at, last_failed_at=EXCLUDED.last_failed_at,
           notified_at=EXCLUDED.notified_at, resolved_at=NULL`,
      )
      .run(source, message, count, firstAt, now, notify ? now : prev?.notified_at ?? null);

    if (notify) {
      const again = count > 1 ? ` (ยังไม่หาย · พังมาแล้ว ${count} รอบ ตั้งแต่ ${fmt(firstAt)})` : "";
      await sendToAdmins(
        `⚠️ ระบบ OA: ${LABEL[source]} ล้มเหลว${again}`,
        `สาเหตุ: ${message}\n\nตรวจสอบได้ที่หน้าแอดมินของระบบ หรือ log ของเซิร์ฟเวอร์`,
      );
    }
  } catch (e) {
    console.error(`[system-alert] บันทึก/แจ้งเตือน ${source} ไม่สำเร็จ`, e);
  }
}

/** งานนี้สำเร็จ — ถ้าก่อนหน้านี้พังอยู่ ให้ปิดเรื่องและแจ้งว่าหายแล้ว */
export async function reportOk(source: AlertSource): Promise<void> {
  try {
    const prev = await getRow(source);
    if (!prev || prev.status === "OK") return;
    await db
      .prepare("UPDATE system_alerts SET status='OK', fail_count=0, resolved_at=? WHERE source=?")
      .run(nowText(), source);
    // เคยแจ้งว่าพังไปแล้วเท่านั้นถึงต้องแจ้งว่าหาย ไม่งั้นคนรับจะงงว่าอะไรหาย
    if (prev.notified_at) {
      await sendToAdmins(`✅ ระบบ OA: ${LABEL[source]} กลับมาทำงานปกติแล้ว`, `เคยล้มเหลวตั้งแต่ ${fmt(prev.first_failed_at)}`);
    }
  } catch (e) {
    console.error(`[system-alert] ปิดเรื่อง ${source} ไม่สำเร็จ`, e);
  }
}

/** สถานะล่าสุดของทุกแหล่ง (สำหรับแสดงในหน้าแอดมิน/เทสต์) */
export async function alertStatus(): Promise<Row[]> {
  return (await db.prepare("SELECT * FROM system_alerts ORDER BY source").all()) as Row[];
}

function fmt(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso.includes("T") ? iso : `${iso.replace(" ", "T")}Z`);
  return d.toLocaleString("th-TH", { timeZone: "Asia/Bangkok", dateStyle: "short", timeStyle: "short" });
}

async function admins(): Promise<User[]> {
  return (await db
    .prepare("SELECT * FROM users WHERE role = 'ADMIN' AND active = 1 ORDER BY id")
    .all()) as User[];
}

/**
 * ส่งถึงแอดมินทุกคนที่ใช้งานอยู่ — Lark (ส่งตรง หรือผ่านระบบกลาง) และอีเมลถ้าตั้งไว้
 * ส่งทุกช่องทางที่มี เพราะสิ่งที่พังอาจเป็นช่องทางใดช่องทางหนึ่งเสียเอง
 */
async function sendToAdmins(title: string, body: string): Promise<void> {
  const list = await admins();
  if (list.length === 0) {
    console.warn(`[system-alert] ไม่มีแอดมินให้แจ้ง: ${title}`);
    return;
  }
  const link = (process.env.APP_BASE_URL || "").replace(/\/+$/, "");
  const text = `${title}\n${body}${link ? `\n👉 ${link}/admin/reminders` : ""}`;
  let delivered = 0;

  if (larkReady()) {
    try {
      const ids = await resolveLarkIds(list);
      for (const u of list) {
        const openId = ids.get(u.id);
        if (!openId) continue;
        try {
          await sendCard(openId, {
            config: { wide_screen_mode: true },
            header: { title: { tag: "plain_text", content: title }, template: title.startsWith("✅") ? "green" : "red" },
            elements: [{ tag: "markdown", content: body + (link ? `\n[เปิดระบบ](${link}/admin/reminders)` : "") }],
          });
          delivered++;
        } catch (e) {
          console.error(`[system-alert] ส่ง Lark ถึง ${u.email} ไม่สำเร็จ`, e);
        }
      }
    } catch (e) {
      console.error("[system-alert] หา Lark ID ของแอดมินไม่สำเร็จ", e);
    }
  } else if (centralNotifyReady()) {
    for (const u of list) {
      if (!u.email) continue;
      try {
        await sendViaCentral(u.email, text);
        delivered++;
      } catch (e) {
        console.error(`[system-alert] ส่งผ่านระบบกลางถึง ${u.email} ไม่สำเร็จ`, e);
      }
    }
  }

  if (mailReady()) {
    for (const u of list) {
      if (!u.email) continue;
      try {
        await sendMail(u.email, title, text);
        delivered++;
      } catch (e) {
        console.error(`[system-alert] ส่งอีเมลถึง ${u.email} ไม่สำเร็จ`, e);
      }
    }
  }

  // ส่งไม่ถึงใครเลย — อย่างน้อยต้องอยู่ใน log ให้คนที่เปิดดูเจอ
  console.warn(`[system-alert] ${title} — ${body.replace(/\n/g, " ")} (ส่งถึง ${delivered} ช่องทาง)`);
}
