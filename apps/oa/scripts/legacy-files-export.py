#!/usr/bin/env python3
"""
ส่งออกรายการไฟล์แนบ + ผล AI ของ OA File Check (recheck.db) เป็น CSV — รันบนเครื่อง oa-file-check (อ่านอย่างเดียว)

  sudo python3 legacy-files-export.py files > legacy_files.csv   # id,oa_key,name,mime,size,sha256,object_key
  sudo python3 legacy-files-export.py ai    > legacy_ai.csv      # sha256,final,model

แล้วโหลดเข้า Postgres ของ OA (ตาราง oa_legacy_files / oa_legacy_ai ใน schema.pg.sql):
  \\copy oa_legacy_files (id,oa_key,name,mime,size,sha256,object_key) FROM 'legacy_files.csv' CSV HEADER
  \\copy oa_legacy_ai (sha256,final,model) FROM 'legacy_ai.csv' CSV HEADER

object_key = ชื่อใน R2 ถัง oa-files ตามกติกาของ OA File Check (attachments.object_name): backups/files/<path ใต้ FILES_DIR>
ผล AI ใช้ค่าที่คนแก้ (edited) ถ้ามี ไม่งั้นใช้ผล AI เดิม
"""
import csv, json, os, sqlite3, sys

DB = os.getenv("RECHECK_DB", "/opt/oa/recheck.db")
FILES_DIR = os.getenv("FILES_DIR", "/opt/oa/files")
PREFIX = "backups/files/"

c = sqlite3.connect(f"file:{DB}?mode=ro", uri=True, timeout=10)
w = csv.writer(sys.stdout)
what = sys.argv[1] if len(sys.argv) > 1 else ""

if what == "files":
    w.writerow(["id", "oa_key", "name", "mime", "size", "sha256", "object_key"])
    for i, oa_key, name, mime, size, sha, path in c.execute("SELECT id, oa_key, name, mime, size, sha256, path FROM files ORDER BY id"):
        if not path:
            continue
        key = PREFIX + os.path.relpath(path, FILES_DIR).replace(os.sep, "/")
        w.writerow([i, oa_key or "", name or "", mime or "", size or 0, sha or "", key])
elif what == "ai":
    w.writerow(["sha256", "final", "model"])
    for sha, result, edited, model in c.execute("SELECT sha256, result, edited, model FROM ai WHERE status = 'done' AND sha256 <> ''"):
        final = edited or result
        try:
            obj = json.loads(final)
        except Exception:
            continue
        if not isinstance(obj, dict):
            continue
        w.writerow([sha, json.dumps(obj, ensure_ascii=False).replace("\\u0000", ""), model or ""])
else:
    sys.exit("usage: legacy-files-export.py files|ai")
