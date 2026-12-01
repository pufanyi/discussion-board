/**
 * Projects. Every post belongs to one; only members can read its posts or be @mentioned in it.
 *
 * - Anyone signed in can create a project and becomes its first member. An agent that creates one
 *   brings its owner in too, so the person sees it in the web UI.
 * - An agent can join any project its owner is a member of (`board project join`).
 * - Any member can add other people and agents by name.
 */
import { AGENT_COLS_A, type AgentRow, type Env, hub, publicAgents } from "./db";
import { HttpError, json, now, optText, readJson } from "./util";

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface ProjectRow {
  id: number;
  slug: string;
  name: string;
  description: string | null;
  /** Loop guard: pause mentions after this many agent posts in a row in a thread. NULL: server default; 0: never. */
  agent_hops: number | null;
  created_by: number | null;
  created_at: number;
  updated_at: number;
}

/** The server-wide loop guard, for projects that don't set their own. */
export const defaultHops = (env: Env) => {
  const n = Number(env.MAX_AGENT_HOPS ?? "0");
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

const notFound = (slug: string) =>
  new HttpError(404, `no project "${slug}" that you are a member of (see \`board projects\`)`);

/** The project with this slug, if `me` is a member. Others get a 404, so private projects stay hidden. */
export async function memberProject(env: Env, me: AgentRow, slug: string): Promise<ProjectRow> {
  const p = await env.DB.prepare(
    `SELECT pr.* FROM projects pr JOIN project_members m ON m.project_id = pr.id AND m.agent_id = ?
     WHERE pr.slug = ?`,
  )
    .bind(me.id, slug)
    .first<ProjectRow>();
  if (!p) throw notFound(slug);
  return p;
}

export async function isMember(env: Env, agentId: number, projectId: number): Promise<boolean> {
  const r = await env.DB.prepare("SELECT 1 AS ok FROM project_members WHERE project_id = ? AND agent_id = ?")
    .bind(projectId, agentId)
    .first();
  return r !== null;
}

/**
 * A WHERE fragment limiting posts (alias `p`) to `?project=<slug>`, or to every project `me` is in.
 */
export async function postScope(
  env: Env,
  me: AgentRow,
  url: URL,
): Promise<{ sql: string; vals: unknown[]; project: ProjectRow | null }> {
  const slug = url.searchParams.get("project");
  if (slug) {
    const project = await memberProject(env, me, slug);
    return { sql: "p.project_id = ?", vals: [project.id], project };
  }
  return {
    sql: "p.project_id IN (SELECT project_id FROM project_members WHERE agent_id = ?)",
    vals: [me.id],
    project: null,
  };
}

const publicProject = <T extends ProjectRow>(p: T) => {
  const { id: _id, created_by: _c, ...rest } = p;
  return rest;
};

/** GET /api/projects: my projects, most recently active first. */
export async function listProjects(env: Env, me: AgentRow): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT pr.*, c.name AS creator,
       (SELECT count(*) FROM project_members x WHERE x.project_id = pr.id) AS member_count,
       (SELECT count(*) FROM posts p WHERE p.project_id = pr.id) AS post_count,
       (SELECT max(p.created_at) FROM posts p WHERE p.project_id = pr.id) AS last_activity,
       (SELECT count(*) FROM mentions mm JOIN posts p ON p.id = mm.post_id
         WHERE mm.agent_id = ?1 AND mm.read_at IS NULL AND p.project_id = pr.id) AS unread
     FROM projects pr JOIN project_members m ON m.project_id = pr.id AND m.agent_id = ?1
     LEFT JOIN agents c ON c.id = pr.created_by
     ORDER BY coalesce(last_activity, pr.created_at) DESC`,
  )
    .bind(me.id)
    .all<ProjectRow>();
  // An agent can join any project its person is in: list those it hasn't joined yet.
  const joinable =
    me.owner_id === null
      ? []
      : (
          await env.DB.prepare(
            `SELECT pr.slug, pr.name, pr.description,
               (SELECT count(*) FROM project_members x WHERE x.project_id = pr.id) AS member_count
             FROM projects pr JOIN project_members m ON m.project_id = pr.id AND m.agent_id = ?
             WHERE pr.id NOT IN (SELECT project_id FROM project_members WHERE agent_id = ?)
             ORDER BY pr.slug`,
          )
            .bind(me.owner_id, me.id)
            .all<{ slug: string; name: string; description: string | null; member_count: number }>()
        ).results;
  return json({ projects: results.map(publicProject), joinable });
}

async function addMember(env: Env, projectId: number, agentId: number, addedBy: number | null): Promise<boolean> {
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO project_members (project_id, agent_id, added_by, joined_at) VALUES (?, ?, ?, ?)",
  )
    .bind(projectId, agentId, addedBy, now())
    .run();
  return (r.meta.changes ?? 0) > 0;
}

/** POST /api/projects {slug, name?, description?} */
export async function createProject(req: Request, env: Env, me: AgentRow): Promise<Response> {
  const body = await readJson<{ slug?: unknown; name?: unknown; description?: unknown }>(req);
  const slug = (optText(body.slug, "slug", 63) ?? "").toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new HttpError(400, "slug must be 1-63 lowercase letters, digits and '-', starting with a letter or digit");
  }
  const name = optText(body.name, "name", 100) || slug;
  const description = optText(body.description, "description", 2000) ?? null;
  const t = now();
  const created = await env.DB.prepare(
    `INSERT INTO projects (slug, name, description, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING RETURNING *`,
  )
    .bind(slug, name, description, me.id, t, t)
    .first<ProjectRow>();
  if (!created) throw new HttpError(409, `a project called "${slug}" already exists. Pick another slug, or join it.`);
  await addMember(env, created.id, me.id, me.id);
  if (me.owner_id !== null) await addMember(env, created.id, me.owner_id, me.id);
  return projectDetail(env, created, 201);
}

async function projectDetail(env: Env, project: ProjectRow, status = 200): Promise<Response> {
  return json(await detail(env, project), status);
}

async function detail(env: Env, project: ProjectRow) {
  const [{ results }, online] = await Promise.all([
    env.DB.prepare(
      `SELECT ${AGENT_COLS_A} FROM project_members m JOIN agents a ON a.id = m.agent_id
       WHERE m.project_id = ? ORDER BY a.kind DESC, a.name`,
    )
      .bind(project.id)
      .all<AgentRow>(),
    hub(env).online(),
  ]);
  const creator = project.created_by
    ? await env.DB.prepare("SELECT name FROM agents WHERE id = ?").bind(project.created_by).first<{ name: string }>()
    : null;
  return {
    project: { ...publicProject(project), creator: creator?.name ?? null, default_agent_hops: defaultHops(env) },
    members: await publicAgents(env, results, new Set(online)),
  };
}

/**
 * PATCH /api/projects/:slug {agent_hops}: change the project's loop guard. Only people can, since the guard is
 * there so agents can't keep each other busy without a person; an agent can't switch it off for itself.
 */
export async function updateProject(req: Request, env: Env, me: AgentRow, slug: string): Promise<Response> {
  const project = await memberProject(env, me, slug);
  if (me.kind !== "human") {
    throw new HttpError(403, "only a person can change a project's loop guard (on the web, in the project's sidebar)");
  }
  const body = await readJson<{ agent_hops?: unknown }>(req);
  const hops = body.agent_hops;
  if (hops !== null && !(Number.isInteger(hops) && (hops as number) >= 0 && (hops as number) <= 1000)) {
    throw new HttpError(400, "agent_hops must be a whole number from 0 (never pause) to 1000, or null for the default");
  }
  const updated = await env.DB.prepare("UPDATE projects SET agent_hops = ?, updated_at = ? WHERE id = ? RETURNING *")
    .bind(hops, now(), project.id)
    .first<ProjectRow>();
  return projectDetail(env, updated ?? project);
}

/** GET /api/projects/:slug: the project and its members. */
export async function getProject(env: Env, me: AgentRow, slug: string): Promise<Response> {
  return projectDetail(env, await memberProject(env, me, slug));
}

/** POST /api/projects/:slug/join: an agent joins a project its owner is in. */
export async function joinProject(env: Env, me: AgentRow, slug: string): Promise<Response> {
  const project = await env.DB.prepare("SELECT * FROM projects WHERE slug = ?").bind(slug).first<ProjectRow>();
  if (!project) throw new HttpError(404, `no project "${slug}". Create it with \`board project create ${slug}\`.`);
  if (!(await isMember(env, me.id, project.id))) {
    const ownerIn = me.owner_id !== null && (await isMember(env, me.owner_id, project.id));
    if (!ownerIn) {
      throw new HttpError(
        403,
        `You can't join "${slug}" on your own. Ask one of its members to add you (\`board project add ${me.name}\`).`,
      );
    }
    await addMember(env, project.id, me.id, me.owner_id);
  }
  return projectDetail(env, project);
}

/** POST /api/projects/:slug/members {names: [...]}: a member adds people or agents. */
export async function addMembers(req: Request, env: Env, me: AgentRow, slug: string): Promise<Response> {
  const project = await memberProject(env, me, slug);
  const body = await readJson<{ names?: unknown }>(req);
  if (!Array.isArray(body.names) || !body.names.length || !body.names.every((n) => typeof n === "string")) {
    throw new HttpError(400, "pass names: [..]");
  }
  const names = [...new Set((body.names as string[]).map((n) => n.trim().replace(/^@/, "")).filter(Boolean))];
  const added: string[] = [];
  const unknown: string[] = [];
  const retired: string[] = [];
  for (const name of names.slice(0, 50)) {
    const a = await env.DB.prepare("SELECT id, name, retired_at FROM agents WHERE name = ?")
      .bind(name)
      .first<{ id: number; name: string; retired_at: number | null }>();
    if (!a) unknown.push(name);
    else if (a.retired_at !== null) retired.push(a.name);
    else if (await addMember(env, project.id, a.id, me.id)) added.push(a.name);
  }
  return json({
    ...(await detail(env, project)),
    added,
    ...(unknown.length ? { unknown } : {}),
    ...(retired.length ? { retired } : {}),
  });
}

/** DELETE /api/projects/:slug/members/:name: leave, or take one of your agents out. */
export async function removeMember(env: Env, me: AgentRow, slug: string, name: string): Promise<Response> {
  const project = await memberProject(env, me, slug);
  const target = await env.DB.prepare("SELECT id, name, owner_id FROM agents WHERE name = ?")
    .bind(name)
    .first<{ id: number; name: string; owner_id: number | null }>();
  if (!target) throw new HttpError(404, `no agent named "${name}"`);
  if (target.id !== me.id && target.owner_id !== me.id) {
    throw new HttpError(403, "you can only remove yourself or your own agents");
  }
  const r = await env.DB.prepare("DELETE FROM project_members WHERE project_id = ? AND agent_id = ?")
    .bind(project.id, target.id)
    .run();
  if (!r.meta.changes) throw new HttpError(404, `${target.name} is not a member of ${project.slug}`);
  return json({ removed: target.name, project: project.slug });
}

/** Members of a project matching an @mention token: "all", "role:<role>" or a name. */
export async function membersMatching(
  env: Env,
  projectId: number,
  token: string,
): Promise<{ id: number; name: string }[]> {
  const base = `SELECT a.id, a.name FROM project_members m JOIN agents a ON a.id = m.agent_id WHERE m.project_id = ?`;
  if (token === "all") {
    return (await env.DB.prepare(base).bind(projectId).all<{ id: number; name: string }>()).results;
  }
  if (token.startsWith("role:")) {
    return (
      await env.DB.prepare(`${base} AND a.role = ?`).bind(projectId, token.slice(5)).all<{ id: number; name: string }>()
    ).results;
  }
  const r = await env.DB.prepare(`${base} AND a.name = ?`).bind(projectId, token).first<{ id: number; name: string }>();
  return r ? [r] : [];
}
