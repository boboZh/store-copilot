// 两端共用巡店业务网关的封闭响应模型。业务级权限仍由服务端复核。
export type Purpose = "NEW" | "OPEN" | "HISTORY";
export type View = { kind: "TENANT" } | { kind: "ORG" | "STORE"; id: string };
export interface Selection {
  role_id: string;
  grant_id: string;
}
export interface Choice extends Selection {
  name: string;
  scope_type:
    "TENANT" | "ORG_SUBTREE" | "ASSIGNED_STORES" | "OWN_STORES" | "SELF";
  can_use_tenant_view: boolean;
}
export interface Summary {
  account_id: string;
  membership_id: string;
  tenant_id: string;
  client_id: string;
  display_name: string;
  session_ref: string;
  context_version: string;
  access: "NONE" | "BASIC" | "SELECT_ROLE" | "SELECT_VIEW" | "READY";
  selection?: Selection;
  view?: View;
  view_name?: string;
  available_actions?: string[];
}
type Status = "ACTIVE" | "DISABLED" | "ARCHIVED";
type Kind = "HQ" | "REGION" | "AREA" | "DEPARTMENT";
interface Base {
  id: string;
  name: string;
  status: Status;
  effective_status: Status;
  revision: number;
  directory_version?: number;
  ancestor_path?: { id: string; kind: Kind; name: string }[];
}
export type StoreNode = Base & {
  kind: "STORE";
  parent_id: string;
  store_code: string;
  lifecycle_stage: "PREPARING" | "RAMP_UP" | "REGULAR";
  planned_opening_date: string | null;
  actual_opening_date: string | null;
  address?: string | null;
};
export type DirectoryNode =
  StoreNode | (Base & { kind: Kind; parent_id?: string });
export interface Page<T> {
  items: T[];
  next_cursor?: string;
  org_authz_version: number;
  authz_version?: number;
  org_directory_version?: number;
}
export interface NodeFilter extends Selection {
  purpose: Purpose;
  query?: string;
  parent_id?: string;
  kind?: DirectoryNode["kind"];
  cursor?: string;
}
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error("视角或权限数据不完整，请刷新后重试");
}
function fields(o: unknown, required: string, optional = "") {
  ensure(o && typeof o === "object" && !Array.isArray(o));
  const keys = Object.keys(o);
  const must = required.split(" ");
  const allowed = [...must, ...optional.split(" ").filter(Boolean)];
  ensure(
    must.every((k) => keys.includes(k)) &&
      keys.every((k) => allowed.includes(k)),
  );
}
function text(s: string, length = 100) {
  return typeof s === "string" && !!s.trim() && Array.from(s).length <= length;
}
function uuid(s: string) {
  return (
    typeof s === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s)
  );
}
function version(v: number | undefined) {
  return Number.isSafeInteger(v) && Number(v) > 0;
}
function distinct<T>(items: T[], key: (x: T) => string, max = 100) {
  ensure(
    Array.isArray(items) &&
      items.length <= max &&
      new Set(items.map(key)).size === items.length,
  );
}
function codes(actions: string[]) {
  distinct(actions, (x) => x, 32);
  ensure(
    actions.every(
      (a) => text(a) && /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(a),
    ),
  );
}
export function summary(raw: unknown): Summary {
  const p = raw as Summary;
  const base =
    "account_id membership_id tenant_id client_id display_name session_ref context_version access";
  const ready = p?.access === "READY";
  const selected = ready || p?.access === "SELECT_VIEW";
  fields(
    p,
    base + (selected ? " selection" : "") + (ready ? " view" : ""),
    ready ? "view_name available_actions" : "",
  );
  ensure(
    [p.account_id, p.tenant_id, p.membership_id].every(uuid) &&
      text(p.client_id) &&
      text(p.display_name),
  );
  ensure(
    text(p.session_ref) &&
      /^[a-f0-9]{64}$/.test(p.session_ref) &&
      text(p.context_version) &&
      /^[1-9][0-9]{0,18}$/.test(p.context_version),
  );
  ensure(selected || ["BASIC", "NONE", "SELECT_ROLE"].includes(p.access));
  if (selected) {
    const s = p.selection!;
    fields(s, "role_id grant_id");
    ensure(uuid(s.role_id) && uuid(s.grant_id));
  }
  if (ready) {
    const v = p.view!;
    fields(v, v?.kind === "TENANT" ? "kind" : "kind id");
    ensure(
      v.kind === "TENANT" || (["STORE", "ORG"].includes(v.kind) && uuid(v.id)),
    );
    if ("view_name" in p) ensure(text(p.view_name!));
    if ("available_actions" in p) codes(p.available_actions!);
  }
  return p;
}
export function binding(c: Selection): Selection {
  return { role_id: c.role_id, grant_id: c.grant_id };
}
export function viewKey(v?: View) {
  return !v ? "" : v.kind === "TENANT" ? v.kind : v.kind + ":" + v.id;
}
export function switched(
  old: Summary,
  next: Summary,
  s: Selection,
  view?: View,
) {
  for (const k of [
    "session_ref",
    "account_id",
    "tenant_id",
    "membership_id",
    "client_id",
  ] as const)
    ensure(old[k] === next[k]);
  ensure(
    s.role_id === next.selection?.role_id &&
      s.grant_id === next.selection?.grant_id,
  );
  if (view) ensure(viewKey(view) === viewKey(next.view));
  const changed =
    s.role_id !== old.selection?.role_id ||
    s.grant_id !== old.selection?.grant_id ||
    viewKey(old.view) !== viewKey(next.view);
  // 版本始终以十进制字符串传输，小程序不依赖 BigInt。
  const previous = old.context_version;
  const suffix = previous.match(/9*$/)![0];
  const index = previous.length - suffix.length - 1;
  const increment =
    (index < 0
      ? "1"
      : previous.slice(0, index) + String(Number(previous[index]) + 1)) +
    "0".repeat(suffix.length);
  ensure(next.context_version === (changed ? increment : previous));
}
function page<T>(p: Page<T>, role: boolean, key: (x: T) => string) {
  fields(
    p,
    "items org_authz_version" + (role ? " authz_version" : ""),
    role ? "next_cursor" : "next_cursor org_directory_version",
  );
  ensure(version(p.org_authz_version));
  if (role) ensure(version(p.authz_version));
  if ("org_directory_version" in p) ensure(version(p.org_directory_version));
  if ("next_cursor" in p) ensure(text(p.next_cursor!, 2048));
  distinct(p.items, key);
}
export function choices(raw: unknown) {
  const p = raw as Page<Choice>;
  page(p, true, (c) => c.grant_id);
  for (const c of p.items) {
    fields(c, "role_id grant_id name scope_type can_use_tenant_view");
    ensure(
      uuid(c.role_id) &&
        uuid(c.grant_id) &&
        text(c.name) &&
        typeof c.can_use_tenant_view === "boolean",
    );
    ensure(
      [
        "TENANT",
        "ORG_SUBTREE",
        "ASSIGNED_STORES",
        "OWN_STORES",
        "SELF",
      ].includes(c.scope_type),
    );
  }
  return p;
}
function date(v: string | null) {
  return (
    v === null ||
    (typeof v === "string" &&
      /^(?!0000)\d{4}-\d\d-\d\d$/.test(v) &&
      Number.isFinite(Date.parse(v)) &&
      new Date(v).toISOString().slice(0, 10) === v)
  );
}
export function nodes(raw: unknown, filter: NodeFilter) {
  ensure(["NEW", "OPEN", "HISTORY"].includes(filter.purpose));
  const p = raw as Page<DirectoryNode>;
  page(p, false, (n) => n.id);
  const org = ["HQ", "REGION", "AREA", "DEPARTMENT"];
  for (const n of p.items) {
    const base =
      "id kind name status effective_status revision" +
      (n.kind === "HQ" ? "" : " parent_id");
    fields(
      n,
      base +
        (n.kind === "STORE"
          ? " store_code lifecycle_stage planned_opening_date actual_opening_date"
          : ""),
      "ancestor_path directory_version" +
        (n.kind === "STORE" ? " address" : ""),
    );
    ensure(
      uuid(n.id) &&
        text(n.name) &&
        version(n.revision) &&
        (n.kind === "HQ" || uuid(n.parent_id!)),
    );
    if ("directory_version" in n) ensure(version(n.directory_version));
    if ("ancestor_path" in n) {
      distinct(n.ancestor_path!, (a) => a.id, 32);
      for (const a of n.ancestor_path!) {
        fields(a, "id kind name");
        ensure(uuid(a.id) && org.includes(a.kind) && text(a.name));
      }
    }
    ensure(!filter.kind || filter.kind === n.kind);
    ensure(!filter.parent_id || filter.parent_id === n.parent_id);
    ensure(
      [n.status, n.effective_status].every((s) =>
        ["ACTIVE", "DISABLED", "ARCHIVED"].includes(s),
      ),
    );
    if (filter.purpose === "NEW") ensure(n.effective_status === "ACTIVE");
    if (filter.purpose === "OPEN") ensure(n.effective_status !== "ARCHIVED");
    if (n.kind === "STORE") {
      ensure(
        text(n.store_code, 64) &&
          ["PREPARING", "RAMP_UP", "REGULAR"].includes(n.lifecycle_stage),
      );
      ensure(date(n.planned_opening_date) && date(n.actual_opening_date));
      if ("address" in n) ensure(n.address === null || text(n.address!, 500));
    } else ensure(org.includes(n.kind));
  }
  return p;
}
export function actions(raw: unknown, requested: string[]) {
  const result = raw as {
    available_actions: string[];
    operation_results: {
      operation: string;
      allowed: boolean;
      restriction: string;
    }[];
  };
  fields(result, "available_actions operation_results");
  codes(requested);
  codes(result.available_actions);
  distinct(result.operation_results, (r) => r.operation, 32);
  ensure(
    requested.length > 0 &&
      result.operation_results.length === requested.length,
  );
  for (const r of result.operation_results) {
    fields(r, "operation allowed restriction");
    ensure(requested.includes(r.operation) && typeof r.allowed === "boolean");
    ensure(r.allowed === result.available_actions.includes(r.operation));
    ensure(
      r.allowed
        ? ["NONE", "SELF"].includes(r.restriction)
        : r.restriction === "DENY",
    );
  }
  ensure(result.available_actions.every((op) => requested.includes(op)));
  return result.available_actions;
}
export function lossAlerts(raw: unknown, requested: string[]) {
  const data = raw as { alert_store_ids: string[] };
  fields(data, "alert_store_ids");
  distinct(requested, (x) => x);
  distinct(data.alert_store_ids, (x) => x);
  ensure(requested.length && requested.every(uuid));
  const ordered = requested.filter((id) => data.alert_store_ids.includes(id));
  ensure(JSON.stringify(ordered) === JSON.stringify(data.alert_store_ids));
  return ordered;
}
