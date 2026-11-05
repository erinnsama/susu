import { json, nowIso, genId, readJson, isIsoDate, badRequest } from "../lib/util.js";

const STATUSES = ["todo", "doing", "done"];
const PRIORITIES = ["low", "normal", "high"];
const TODAY_PINS = ["in", "out"];

const PATCHABLE = {
  title: "title",
  projectId: "project_id",
  status: "status",
  dueDate: "due_date",
  priority: "priority",
  notes: "notes",
  link: "link",
  todayPin: "today_pin"
};

function rowToTask(r) {
  return {
    id: r.id,
    title: r.title,
    projectId: r.project_id,
    status: r.status,
    dueDate: r.due_date,
    priority: r.priority,
    notes: r.notes,
    link: r.link,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
    todayPin: r.today_pin || null
  };
}

/** 回傳錯誤訊息字串，沒問題就回 null */
function validate(body, { partial }) {
  if (!partial || body.title !== undefined) {
    const title = String(body.title || "").trim();
    if (!title) return "任務名稱不能空白";
    if (title.length > 120) return "任務名稱不能超過 120 字";
  }
  if (body.status !== undefined && !STATUSES.includes(body.status)) {
    return `status 只能是 ${STATUSES.join(" / ")}`;
  }
  if (body.priority !== undefined && !PRIORITIES.includes(body.priority)) {
    return `priority 只能是 ${PRIORITIES.join(" / ")}`;
  }
  if (body.dueDate !== undefined && body.dueDate !== null && body.dueDate !== "" && !isIsoDate(body.dueDate)) {
    return "截止日期格式要是 YYYY-MM-DD";
  }
  if (body.todayPin !== undefined && body.todayPin !== null && !TODAY_PINS.includes(body.todayPin)) {
    return `todayPin 只能是 ${TODAY_PINS.join(" / ")} 或 null`;
  }
  if (body.notes !== undefined && String(body.notes || "").length > 500) {
    return "備註不能超過 500 字";
  }
  if (body.link !== undefined && body.link !== null && body.link !== "") {
    const link = String(body.link).trim();
    if (link.length > 2000) return "連結不能超過 2000 字";
    if (!/^https?:\/\//i.test(link)) return "連結要以 http:// 或 https:// 開頭";
  }
  return null;
}

async function projectExists(db, id) {
  if (!id) return true;
  const row = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first();
  return Boolean(row);
}

export async function handleTasks(request, env, url) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api","tasks", id?]
  const id = parts[2];
  const db = env.DB;

  if (request.method === "GET" && !id) {
    // 給 Claude 排程用的篩選：?status=todo&projectId=xxx&dueBefore=2026-09-20
    const where = [];
    const binds = [];
    const status = url.searchParams.get("status");
    if (status) {
      const wanted = status.split(",").filter((s) => STATUSES.includes(s));
      if (!wanted.length) return badRequest(`status 只能是 ${STATUSES.join(" / ")}`);
      where.push(`status IN (${wanted.map(() => "?").join(",")})`);
      binds.push(...wanted);
    }
    const projectId = url.searchParams.get("projectId");
    if (projectId) {
      where.push("project_id = ?");
      binds.push(projectId);
    }
    const dueBefore = url.searchParams.get("dueBefore");
    if (dueBefore) {
      if (!isIsoDate(dueBefore)) return badRequest("dueBefore 格式要是 YYYY-MM-DD");
      where.push("due_date IS NOT NULL AND due_date <= ?");
      binds.push(dueBefore);
    }
    const sql =
      "SELECT * FROM tasks" +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      " ORDER BY created_at ASC";
    const { results } = await db.prepare(sql).bind(...binds).all();
    return json(results.map(rowToTask));
  }

  if (request.method === "GET" && id) {
    const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
    if (!row) return json({ error: "找不到這個任務" }, 404);
    return json(rowToTask(row));
  }

  if (request.method === "POST" && !id) {
    const body = await readJson(request);
    if (!body) return badRequest("請求內容不是合法的 JSON");
    const problem = validate(body, { partial: false });
    if (problem) return badRequest(problem);
    if (!(await projectExists(db, body.projectId))) return badRequest("指定的專案不存在");

    const tid = genId();
    const ts = nowIso();
    const initialStatus = body.status || "todo";
    await db
      .prepare(
        `INSERT INTO tasks (id, title, project_id, status, due_date, priority, notes, link, created_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        tid,
        String(body.title).trim(),
        body.projectId || null,
        initialStatus,
        body.dueDate || null,
        body.priority || "normal",
        body.notes || "",
        body.link ? String(body.link).trim() : null,
        ts,
        ts,
        initialStatus === "done" ? ts : null
      )
      .run();
    const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(tid).first();
    return json(rowToTask(row), 201);
  }

  if (request.method === "PATCH" && id) {
    const body = await readJson(request);
    if (!body) return badRequest("請求內容不是合法的 JSON");
    const problem = validate(body, { partial: true });
    if (problem) return badRequest(problem);
    if (body.projectId !== undefined && !(await projectExists(db, body.projectId))) {
      return badRequest("指定的專案不存在");
    }

    const existing = await db.prepare("SELECT id, status, due_date FROM tasks WHERE id = ?").bind(id).first();
    if (!existing) return json({ error: "找不到這個任務" }, 404);

    const fields = [];
    const values = [];
    for (const key in PATCHABLE) {
      if (body[key] === undefined) continue;
      fields.push(`${PATCHABLE[key]} = ?`);
      if (key === "title") values.push(String(body[key]).trim());
      else if (key === "dueDate") values.push(body[key] || null);
      else if (key === "projectId") values.push(body[key] || null);
      else if (key === "link") values.push(body[key] ? String(body[key]).trim() : null);
      else if (key === "todayPin") values.push(body[key] || null);
      else values.push(body[key]);
    }
    // 她自己改了截止日,就清掉今日任務的釘選,改回依新日期自動判斷
    if (body.dueDate !== undefined && body.todayPin === undefined && (body.dueDate || null) !== (existing.due_date || null)) {
      fields.push("today_pin = ?");
      values.push(null);
    }
    // completed_at 專門記完成的那一刻，不能讓「改標題/備註」之類的其他編輯動作把它帶歪，
    // 所以只在 status 真的跨進/跨出 done 時才動它，而且是跟著 status 的轉換判斷，不是跟著有沒有傳這個欄位。
    if (body.status !== undefined && body.status !== existing.status) {
      fields.push("completed_at = ?");
      values.push(body.status === "done" ? nowIso() : null);
    }
    if (fields.length) {
      fields.push("updated_at = ?");
      values.push(nowIso(), id);
      await db.prepare(`UPDATE tasks SET ${fields.join(", ")} WHERE id = ?`).bind(...values).run();
    }
    const row = await db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
    return json(rowToTask(row));
  }

  if (request.method === "DELETE" && id) {
    const res = await db.prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
    if (res.meta && res.meta.changes === 0) return json({ error: "找不到這個任務" }, 404);
    return json({ ok: true });
  }

  return json({ error: "不支援的操作" }, 405);
}
