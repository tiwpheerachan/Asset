const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers.cjs");
const { uploadError, isAllowedFile, MAX_FILES_PER_REQUEST } = require("../.test-build/lib/attach-rules.js");

/** กติกาไฟล์แนบ: รูปภาพ / PDF / Excel เท่านั้น · ไม่เกิน 20 ไฟล์ต่อคำขอ */
const f = (name, size = 10) => ({ name, size });

describe("uploadError (กติกาล้วน)", () => {
  test("ชนิดที่รับ", () => {
    for (const n of ["a.JPG", "b.jpeg", "c.png", "d.heic", "e.pdf", "f.xlsx", "g.xls", "h.xlsm"]) {
      assert.equal(isAllowedFile(n), true, n);
    }
  });
  test("ชนิดที่ไม่รับ", () => {
    for (const n of ["a.docx", "b.exe", "c.zip", "d.svg", "e.csv", "noext", "f.pdf.exe"]) {
      assert.equal(isAllowedFile(n), false, n);
    }
    assert.match(uploadError([f("x.docx")], 0), /รูปภาพ, PDF หรือ Excel/);
  });
  test("ช่องรูปภาพรับเฉพาะรูป", () => {
    assert.match(uploadError([f("x.pdf")], 0, { imageOnly: true }), /เฉพาะไฟล์รูปภาพ/);
    assert.equal(uploadError([f("x.png")], 0, { imageOnly: true }), null);
  });
  test("ขนาดเกิน 10 MB", () => {
    assert.match(uploadError([f("x.pdf", 11 * 1024 * 1024)], 0), /10 MB/);
  });
  test("จำนวนรวมไม่เกิน 20", () => {
    assert.equal(uploadError(Array.from({ length: 20 }, (_, i) => f(`${i}.pdf`)), 0), null);
    assert.match(uploadError(Array.from({ length: 21 }, (_, i) => f(`${i}.pdf`)), 0), /ไม่เกิน 20/);
    assert.match(uploadError([f("a.pdf"), f("b.pdf")], 19), /อีก 1 ไฟล์/);
    assert.match(uploadError([f("a.pdf")], 20), /ครบ 20 ไฟล์แล้ว/);
    assert.equal(MAX_FILES_PER_REQUEST, 20);
  });
});

function stubNext(sessionId) {
  const fake = (id, exports) => {
    require.cache[id] = { id, filename: id, loaded: true, exports, children: [], paths: [] };
  };
  fake(require.resolve("next/headers"), {
    cookies: async () => ({ get: (k) => (k === "ia_session" ? { value: sessionId } : undefined) }),
  });
  fake(require.resolve("next/cache"), { revalidatePath: () => {}, revalidateTag: () => {} });
}

describe("แนบไฟล์ผ่านความคิดเห็น (action จริง)", () => {
  let req, commentAction, uploadAction;
  before(async () => {
    await h.wipe();
    const dept = await h.makeDept();
    const user = await h.makeUser({ name: "คนแนบ", role: "ADMIN", deptId: dept });
    const tpl = await h.makeTemplate();
    req = await h.makeRequest({ templateId: tpl, requesterId: user.id });
    const sid = `sess-att-${process.pid}`;
    await h.db.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)")
      .run(sid, user.id, new Date(Date.now() + 3600e3).toISOString());
    stubNext(sid);
    ({ commentAction, uploadAction } = require("../.test-build/lib/actions.js"));
  });
  const file = (n) => new File([Buffer.from("x")], n, { type: "application/octet-stream" });
  const send = (action, names, body = "แนบ") => {
    const form = new FormData();
    form.set("request_id", String(req));
    form.set("body", body);
    form.set("field_key", "");
    for (const n of names) form.append("files", file(n));
    return action({}, form);
  };
  const count = async () =>
    Number((await h.db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE request_id=?").get(req)).n);

  test("ไฟล์ Word ถูกปฏิเสธ และไม่บันทึกความคิดเห็น", async () => {
    const res = await send(commentAction, ["สัญญา.docx"], "แนบ word");
    assert.ok(res.error);
    const c = await h.db.prepare("SELECT COUNT(*) AS n FROM request_comments WHERE body='แนบ word'").get();
    assert.equal(Number(c.n), 0);
  });

  test("แนบได้ถึง 20 ไฟล์ เกินแล้วไม่ให้แนบ", async () => {
    const ok = await send(uploadAction, Array.from({ length: 19 }, (_, i) => `ใบเสนอราคา-${i}.pdf`));
    assert.ok(ok.ok, ok.error);
    assert.equal(await count(), 19);
    const tooMany = await send(commentAction, ["a.png", "b.png"]);
    assert.match(tooMany.error ?? "", /อีก 1 ไฟล์/);
    assert.equal(await count(), 19);
    const last = await send(commentAction, ["a.xlsx"]);
    assert.ok(last.ok, last.error);
    assert.equal(await count(), 20);
    const full = await send(uploadAction, ["b.jpg"]);
    assert.match(full.error ?? "", /ครบ 20/);
  });
});
