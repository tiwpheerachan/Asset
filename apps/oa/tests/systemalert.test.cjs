const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const h = require("./helpers.cjs");

/**
 * แจ้งแอดมินเมื่องานเบื้องหลังล้มเหลว — สิ่งที่ต้องไม่พังคือกติกากันแจ้งรัว
 * (แจ้งครั้งแรก · ซ้ำได้วันละครั้ง · หายแล้วแจ้งว่าหาย) และการแจ้งต้องไม่โยน error
 * ออกไปทำให้งานหลักพังเพิ่ม แม้ไม่ได้ตั้งช่องทางแจ้งเตือนไว้เลย (เหมือนในเทสต์)
 */
describe("แจ้งแอดมินเมื่องานเบื้องหลังล้มเหลว", () => {
  let alert;
  before(async () => {
    alert = require("../.test-build/lib/system-alert.js");
    await h.db.prepare("DELETE FROM system_alerts").run();
    await h.makeUser({ role: "ADMIN" });
  });
  const row = (s) => h.db.prepare("SELECT * FROM system_alerts WHERE source = ?").get(s);

  test("กติกาแจ้งซ้ำ (ฟังก์ชันล้วน)", () => {
    const now = Date.parse("2026-12-11T10:00:00Z");
    assert.equal(alert.shouldNotifyFailure(null, now), true, "ไม่เคยพัง → แจ้ง");
    assert.equal(alert.shouldNotifyFailure({ status: "OK", notified_at: "2026-12-11T09:00:00Z" }, now), true, "เคยหายแล้ว พังใหม่ → แจ้ง");
    assert.equal(alert.shouldNotifyFailure({ status: "FAILING", notified_at: "2026-12-11T09:00:00Z" }, now), false, "เพิ่งแจ้งไป → ไม่แจ้งซ้ำ");
    assert.equal(alert.shouldNotifyFailure({ status: "FAILING", notified_at: "2026-12-10T09:59:00Z" }, now), true, "เกิน 24 ชม. → แจ้งซ้ำ");
  });

  test("พังครั้งแรก → บันทึกและถือว่าแจ้งแล้ว · พังซ้ำทันที → นับรอบแต่ไม่แจ้งใหม่", async () => {
    await alert.reportFailure("backup", new Error("ดิสก์เต็ม"));
    const a = await row("backup");
    assert.equal(a.status, "FAILING");
    assert.equal(a.fail_count, 1);
    assert.equal(a.message, "ดิสก์เต็ม");
    assert.ok(a.notified_at, "ต้องบันทึกว่าแจ้งไปแล้ว");

    await alert.reportFailure("backup", "ดิสก์เต็มอีก");
    const b = await row("backup");
    assert.equal(b.fail_count, 2);
    assert.equal(b.notified_at, a.notified_at, "ไม่แจ้งซ้ำภายใน 24 ชม.");
    assert.equal(b.first_failed_at, a.first_failed_at, "จำเวลาที่เริ่มพังไว้");
  });

  test("กลับมาปกติ → ปิดเรื่อง · พังใหม่หลังจากนั้นนับรอบใหม่", async () => {
    await alert.reportOk("backup");
    const a = await row("backup");
    assert.equal(a.status, "OK");
    assert.ok(a.resolved_at);

    await alert.reportFailure("backup", "พังอีกแล้ว");
    const b = await row("backup");
    assert.equal(b.status, "FAILING");
    assert.equal(b.fail_count, 1);
    assert.equal(b.resolved_at, null);
  });

  test("สำเร็จโดยไม่เคยพัง → ไม่สร้างแถว ไม่แจ้งอะไร", async () => {
    await alert.reportOk("oa-sync");
    assert.equal(await row("oa-sync"), undefined);
  });

  test("ไม่ได้ตั้งช่องทางแจ้งเตือน → ไม่โยน error ออกมา", async () => {
    await assert.doesNotReject(alert.reportFailure("notify", undefined));
    assert.equal((await row("notify")).message, "ไม่ทราบสาเหตุ");
  });
});
