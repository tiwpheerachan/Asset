import type { MetadataRoute } from "next";

/**
 * ทำให้ "เพิ่มไปยังหน้าจอหลัก" บนมือถือได้ (PWA) — เปิดแล้วเต็มจอเหมือนแอป ไม่มีแถบเบราว์เซอร์
 *
 * ตั้งใจไม่ใส่ service worker / cache ออฟไลน์ — ข้อมูลอนุมัติต้องสดเสมอและหน้าส่วนใหญ่
 * ต้องล็อกอิน การแคชหน้าไว้มีโอกาสโชว์สถานะเก่าหรือหน้าของคนก่อนหน้า มากกว่าจะได้ประโยชน์
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "One OA",
    short_name: "One OA",
    description: "ระบบยื่นและอนุมัติคำขอภายในองค์กร",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#1f4a85",
    lang: "th",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
    shortcuts: [
      { name: "รอฉันอนุมัติ", url: "/requests?tab=awaiting" },
      { name: "คำขอของฉัน", url: "/requests?tab=mine" },
    ],
  };
}
