/**
 * เอนจินสายอนุมัติ — แปลง "โหนดที่ผู้ดูแลตั้งไว้ในแม่แบบ" ให้เป็น "รายชื่อผู้อนุมัติจริงของคำขอใบนี้"
 *
 * ไฟล์นี้เป็นฟังก์ชันบริสุทธิ์ (ไม่แตะฐานข้อมูล) เพื่อให้ใช้ได้ทั้ง
 *   - ฝั่ง server ตอนส่งอนุมัติจริง (คือค่าที่ถือเป็นทางการ)
 *   - ฝั่ง client ตอนแสดงตัวอย่างสายอนุมัติในฟอร์ม
 * ทั้งสองฝั่งจึงเห็นผลลัพธ์ตรงกันเสมอ
 */
import type { CondOp, FlowNodeFull, JobRole, NodeKind, NodeMode, Stage, User } from "./types";
import { JOB_ROLE_LABEL } from "./types";

/** ข้อมูลผู้จัดทำเท่าที่การสร้างสายอนุมัติต้องใช้ */
export type Requester = Pick<User, "id" | "department_id"> & { manager_id?: number | null };

export type FlowMemberResolved = {
  user_id: number;
  name: string;
  /** รูปโปรไฟล์จากระบบกลาง — ว่างได้ ตกไปใช้วงกลมตัวอักษร */
  avatar?: string;
  job_role: string;
  title: string;
};

export type FlowStep = {
  step_no: number;
  stage: Stage;
  kind: NodeKind;
  mode: NodeMode;
  name: string;
  members: FlowMemberResolved[];
};

export type FlowResult = {
  steps: FlowStep[];
  /** ตำแหน่งงานที่กติกาต้องการแต่ยังไม่มีผู้ใช้คนไหนถือ */
  missing: JobRole[];
  /** ชั้นหัวหน้าที่ขั้นอนุมัติต้องการ แต่ผู้จัดทำไม่มีหัวหน้าชั้นนั้น (ยังไม่ได้กำหนดในระบบ) */
  missingManager: number[];
  /** ขั้นอนุมัติแบบ "ผู้จัดทำเลือกเอง" ที่ยังไม่ได้เลือกใคร */
  missingPick: { node_id: number; name: string }[];
};

/* ---------- เงื่อนไข "เกินงบแผนก" ---------- */

/**
 * ช่องสมมุติที่ใช้ตั้งเงื่อนไขขั้นอนุมัติได้เหมือนช่องในฟอร์ม — ไม่ได้เก็บลงคำขอ
 * ระบบเติมค่าให้ตอนสร้างสายอนุมัติ: "1" = คำขอนี้ทำให้แผนกเกินงบ · "0" = ไม่เกิน
 * ตั้งเงื่อนไขเป็น "เท่ากับ 1" เพื่อเพิ่มขั้นให้ผู้บริหารอนุมัติเมื่อเกินงบ
 */
export const BUDGET_OVER_KEY = "__budget_over";

/* ---------- ผู้จัดทำเลือกผู้อนุมัติเอง (PICK) ---------- */

/** คีย์ใน data ของคำขอที่เก็บผู้อนุมัติที่ผู้จัดทำเลือก: { [node_id]: user_id[] } */
export const PICK_KEY = "__pick";
export type Picks = Record<string, number[]>;

export function picksOf(data: Record<string, unknown>): Picks {
  const raw = data[PICK_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Picks = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(v)) continue;
    const ids = v.map(Number).filter((n) => Number.isInteger(n) && n > 0);
    if (ids.length) out[k] = [...new Set(ids)];
  }
  return out;
}

/** ขั้นที่มีผู้อนุมัติแบบ "ผู้จัดทำเลือกเอง" และใช้กับคำขอใบนี้ — ให้ฟอร์มแสดงช่องเลือก */
export function pickNodes(nodes: FlowNodeFull[], data: Record<string, unknown>, stage?: Stage): FlowNodeFull[] {
  return nodes.filter(
    (n) => nodeApplies(n, data) && (!stage || n.stage === stage) && n.members.some((m) => m.source === "PICK"),
  );
}

/* ---------- เงื่อนไขของโหนด ---------- */

const numeric = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};

/** เงื่อนไขหนึ่งข้อ */
export type CondRule = { field: string; op: Exclude<CondOp, "">; value: string };
/** กลุ่มเงื่อนไข: ข้อในกลุ่มเดียวกันต้องจริงทุกข้อ (AND) · กลุ่มใดกลุ่มหนึ่งจริงก็พอ (OR) */
export type CondGroups = CondRule[][];

const OPS: CondRule["op"][] = ["GTE", "LT", "EQ", "NEQ"];

/** แปลง/ตรวจ JSON เงื่อนไข — ข้อที่ไม่ครบถูกทิ้ง กลุ่มว่างถูกทิ้ง */
export function parseCondJson(raw: string | null | undefined): CondGroups {
  if (!raw) return [];
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(v)) return [];
  return v
    .map((g) =>
      (Array.isArray(g) ? g : [])
        .map((r) => ({
          field: String((r as CondRule)?.field ?? "").trim(),
          op: String((r as CondRule)?.op ?? "") as CondRule["op"],
          value: String((r as CondRule)?.value ?? "").replace(/,/g, "").trim(),
        }))
        .filter((r) => r.field && OPS.includes(r.op)),
    )
    .filter((g) => g.length > 0);
}

/** เงื่อนไขของโหนดในรูปกลุ่ม — รองรับทั้งแบบหลายข้อ (cond_json) และแบบเดิมข้อเดียว */
export function nodeConditions(node: Pick<FlowNodeFull, "cond_json" | "cond_field" | "cond_op" | "cond_value">): CondGroups {
  const groups = parseCondJson(node.cond_json);
  if (groups.length > 0) return groups;
  if (!node.cond_field || !node.cond_op) return [];
  return [[{ field: node.cond_field, op: node.cond_op, value: node.cond_value }]];
}

export function ruleHolds(rule: CondRule, data: Record<string, unknown>): boolean {
  const left = data[rule.field];
  // ช่องเลือกหลายค่า: "เท่ากับ" = มีค่านี้อยู่ในที่เลือก
  if (Array.isArray(left)) {
    const has = left.map(String).includes(rule.value);
    if (rule.op === "EQ") return has;
    if (rule.op === "NEQ") return !has;
    return false;
  }
  if (rule.op === "EQ") return String(left ?? "") === rule.value;
  if (rule.op === "NEQ") return String(left ?? "") !== rule.value;

  const a = numeric(left);
  const b = numeric(rule.value);
  if (a === null || b === null) return false; // เทียบตัวเลขไม่ได้ = ไม่เข้าเงื่อนไข
  return rule.op === "GTE" ? a >= b : a < b;
}

/** โหนดนี้ถูกใช้กับคำขอใบนี้ไหม — ดูจากค่าในฟิลด์ที่ตั้งเป็นเงื่อนไข */
export function nodeApplies(node: FlowNodeFull, data: Record<string, unknown>): boolean {
  if (!node.active) return false;
  const groups = nodeConditions(node);
  if (groups.length === 0) return true;
  return groups.some((g) => g.every((r) => ruleHolds(r, data)));
}

/* ---------- หาตัวบุคคลจากสมาชิกของโหนด ---------- */

/**
 * หัวหน้าชั้นที่ `level` ของผู้จัดทำ (1 = หัวหน้าโดยตรง) — ไล่ตาม manager_id
 * กันข้อมูลวนเป็นวงกลม และข้ามคนที่ปิดบัญชีไปแล้วไม่ได้ (คืน null ให้ผู้ดูแลแก้ข้อมูล)
 */
export function managerAt(users: User[], requester: Requester, level: number): User | null {
  const byId = new Map(users.map((u) => [u.id, u]));
  let cur: number | null | undefined =
    requester.manager_id !== undefined ? requester.manager_id : byId.get(requester.id)?.manager_id;
  const seen = new Set<number>([requester.id]);
  for (let i = 1; cur; i += 1) {
    if (seen.has(cur)) return null;
    seen.add(cur);
    const u = byId.get(cur);
    if (!u || !u.active) return null;
    if (i >= Math.max(1, level)) return u;
    cur = u.manager_id;
  }
  return null;
}

function resolveMember(
  member: FlowNodeFull["members"][number],
  users: User[],
  requester: Requester,
): { user: User | null; missing: JobRole | null } {
  if (member.source === "MANAGER") {
    return { user: managerAt(users, requester, member.level || 1), missing: null };
  }
  if (member.source === "PICK") return { user: null, missing: null };
  if (member.source === "USER") {
    const u = users.find((x) => x.id === member.user_id && x.active);
    return { user: u ?? null, missing: null };
  }

  const role = member.job_role as JobRole;
  const holders = users
    .filter((u) => u.active && u.job_role === role)
    .sort((a, b) => a.id - b.id);
  if (holders.length === 0) return { user: null, missing: role };

  if (member.scope === "DEPT" && requester.department_id !== null) {
    const sameDept = holders.find((u) => u.department_id === requester.department_id);
    if (sameDept) return { user: sameDept, missing: null };
  }
  return { user: holders[0], missing: null };
}

/**
 * สร้างสายอนุมัติของคำขอหนึ่งใบ
 *
 * กติกาที่ใช้เสมอ:
 *  - ผู้จัดทำอนุมัติงานตัวเองได้ (ปิดกฎกันอนุมัติตัวเองแล้ว)
 *  - คนเดิมที่เคยอนุมัติในขั้นก่อนหน้าแล้ว ไม่ต้องอนุมัติซ้ำอีกขั้น
 *  - ขั้นอนุมัติที่ไม่เหลือใครเลย จะถูกข้ามทิ้ง (ขั้นสำเนาถึงไม่ตัดคนซ้ำ)
 */
export function resolveFlow({
  nodes,
  users,
  data,
  requester,
  stage,
}: {
  nodes: FlowNodeFull[];
  users: User[];
  data: Record<string, unknown>;
  requester: Requester;
  /** ระบุเพื่อเอาเฉพาะระดับเดียว — ไม่ระบุ = ทุกระดับ */
  stage?: Stage;
}): FlowResult {
  const applicable = nodes
    .filter((n) => nodeApplies(n, data))
    .filter((n) => (stage ? n.stage === stage : true))
    .sort((a, b) => {
      if (a.stage !== b.stage) return a.stage === "PRELIM" ? -1 : 1;
      if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
      return a.id - b.id;
    });

  const steps: FlowStep[] = [];
  const missing: JobRole[] = [];
  const missingManager: number[] = [];
  const missingPick: { node_id: number; name: string }[] = [];
  const picks = picksOf(data);
  // อนุญาตให้ผู้จัดทำอนุมัติงานตัวเองได้ (ปิดกฎกันอนุมัติตัวเองทั้งระบบ)
  // approvedBy ยังใช้กันอนุมัติซ้ำข้ามขั้นตามเดิม แค่ไม่ตัดผู้จัดทำออกตั้งแต่ต้น
  const approvedBy = new Set<number>();
  const counter: Record<Stage, number> = { PRELIM: 0, FINAL: 0 };

  for (const node of applicable) {
    const members: FlowMemberResolved[] = [];
    const seen = new Set<number>();

    for (const m of node.members) {
      if (m.source === "PICK") {
        // ผู้จัดทำเลือกเองได้หลายคน — ตัดตัวเองออก (อนุมัติงานตัวเองไม่ได้) และคนที่ปิดบัญชีแล้ว
        for (const id of picks[String(node.id)] ?? []) {
          const pu = users.find((x) => x.id === id && x.active);
          if (!pu || pu.id === requester.id || seen.has(pu.id)) continue;
          if (node.kind === "APPROVE" && approvedBy.has(pu.id)) continue;
          seen.add(pu.id);
          members.push({ user_id: pu.id, name: pu.name, avatar: pu.avatar_url || undefined, job_role: "", title: pu.position || "" });
        }
        continue;
      }
      const { user, missing: miss } = resolveMember(m, users, requester);
      if (miss && !missing.includes(miss)) missing.push(miss);
      if (!user) {
        // ขาดหัวหน้าในขั้นที่ต้องอนุมัติ = ต้องฟ้อง (ข้ามเงียบ ๆ จะทำให้เอกสารผ่านโดยไม่มีหัวหน้าดู)
        const lv = m.level || 1;
        if (m.source === "MANAGER" && node.kind === "APPROVE" && !missingManager.includes(lv)) {
          missingManager.push(lv);
        }
        continue;
      }
      if (seen.has(user.id)) continue;
      if (node.kind === "APPROVE" && approvedBy.has(user.id)) continue;
      seen.add(user.id);
      members.push({
        user_id: user.id,
        name: user.name,
        avatar: user.avatar_url || undefined,
        job_role: m.source === "JOB_ROLE" ? m.job_role : "",
        title: user.position || (m.source === "JOB_ROLE" && m.job_role ? JOB_ROLE_LABEL[m.job_role as JobRole] : ""),
      });
    }

    if (members.length === 0) {
      // ขั้นอนุมัติที่ให้ผู้จัดทำเลือกเองแต่ยังไม่ได้เลือก = ต้องเลือกก่อนส่ง (ไม่ข้ามเงียบ ๆ)
      if (node.kind === "APPROVE" && node.members.some((m) => m.source === "PICK")) {
        missingPick.push({ node_id: node.id, name: node.name });
      }
      continue; // ไม่เหลือใครในขั้นนี้ — ข้าม
    }
    if (node.kind === "APPROVE") for (const m of members) approvedBy.add(m.user_id);

    counter[node.stage] += 1;
    steps.push({
      step_no: counter[node.stage],
      stage: node.stage,
      kind: node.kind,
      mode: node.mode,
      name: node.name || defaultNodeName(node, members),
      members,
    });
  }

  return { steps, missing, missingManager, missingPick };
}

function defaultNodeName(node: FlowNodeFull, members: FlowMemberResolved[]): string {
  if (node.kind === "CC") return "สำเนาถึง";
  return members[0]?.title || "ผู้อนุมัติ";
}

/** แม่แบบนี้ต้องผ่านอนุมัติเบื้องต้นก่อนไหม (สำหรับค่าในคำขอชุดนี้) */
export function hasPrelim(nodes: FlowNodeFull[], data: Record<string, unknown>): boolean {
  return nodes.some((n) => n.stage === "PRELIM" && n.kind === "APPROVE" && nodeApplies(n, data));
}
