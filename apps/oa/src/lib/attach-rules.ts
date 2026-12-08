/**
 * กติกาไฟล์แนบของคำขอ — ใช้ทั้งฝั่งเซิร์ฟเวอร์ (ตัดสินจริง) และหน้าเว็บ (ช่อง accept ของปุ่มเลือกไฟล์)
 *
 * - รับเฉพาะ รูปภาพ / PDF / Excel
 * - ต่อคำขอ 1 ใบ แนบรวมกันได้ไม่เกิน 20 ไฟล์ (นับทุกทาง: ช่องในฟอร์ม เซลล์ตาราง ความคิดเห็น แนบตอนอนุมัติ)
 * - ไฟล์ละไม่เกิน 10 MB (กติกาเดิม)
 *
 * ตัดสินจาก "นามสกุลไฟล์" — MIME ที่เบราว์เซอร์ส่งมาเชื่อไม่ได้และบางเครื่องส่งมาว่าง
 * ไม่รับ SVG แม้จะเป็นรูป เพราะมีสคริปต์ฝังได้ (เปิดในเบราว์เซอร์แล้วรันโค้ดได้)
 */

export const MAX_FILES_PER_REQUEST = 20;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".bmp"];
const PDF_EXTS = [".pdf"];
const EXCEL_EXTS = [".xls", ".xlsx", ".xlsm"];
export const ALLOWED_EXTS = [...IMAGE_EXTS, ...PDF_EXTS, ...EXCEL_EXTS];

/** ค่า accept ของ <input type="file"> — เบราว์เซอร์จะกรองให้เลือกได้เฉพาะชนิดนี้ */
export const ATTACH_ACCEPT = ALLOWED_EXTS.join(",");
export const IMAGE_ACCEPT = IMAGE_EXTS.join(",");

const extOf = (name: string) => {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i).toLowerCase();
};

export function isAllowedFile(name: string, imageOnly = false): boolean {
  const ext = extOf(name);
  return (imageOnly ? IMAGE_EXTS : ALLOWED_EXTS).includes(ext);
}

/**
 * ตรวจชุดไฟล์ที่จะเพิ่มเข้าคำขอ — คืนข้อความ error ตัวแรกที่เจอ หรือ null ถ้าผ่าน
 * `existing` = จำนวนไฟล์ที่แนบอยู่แล้วในคำขอนี้
 */
export function uploadError(
  files: { name: string; size: number }[],
  existing: number,
  { imageOnly = false }: { imageOnly?: boolean } = {},
): string | null {
  for (const f of files) {
    if (!isAllowedFile(f.name, imageOnly)) {
      return imageOnly
        ? `${f.name} — ช่องนี้รับเฉพาะไฟล์รูปภาพ`
        : `${f.name} — แนบได้เฉพาะไฟล์รูปภาพ, PDF หรือ Excel`;
    }
    if (f.size > MAX_FILE_BYTES) return `${f.name} ใหญ่เกิน 10 MB`;
  }
  if (existing + files.length > MAX_FILES_PER_REQUEST) {
    const left = Math.max(0, MAX_FILES_PER_REQUEST - existing);
    return left === 0
      ? `คำขอนี้แนบไฟล์ครบ ${MAX_FILES_PER_REQUEST} ไฟล์แล้ว — ลบไฟล์เดิมก่อนถ้าต้องการแนบเพิ่ม`
      : `แนบได้ไม่เกิน ${MAX_FILES_PER_REQUEST} ไฟล์ต่อคำขอ — แนบเพิ่มได้อีก ${left} ไฟล์ (เลือกมา ${files.length})`;
  }
  return null;
}
