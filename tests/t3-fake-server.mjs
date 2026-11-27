#!/usr/bin/env node
// tests/t3-fake-server.mjs - a fake T3 Code server for the t3code backend
// suites (tests/fm-t3-mcp.test.sh, tests/fm-backend-t3code.test.sh).
//
// It serves T3's headless OAuth sign-in (/oauth/mcp/register, /decision,
// /token) and the Orchestrator V2 `/mcp` streamable-HTTP endpoint with the
// tool subset bin/fm-t3-mcp.mjs drives. Shapes follow T3 main 50647de0 and
// 0.0.46 nightly as recorded in docs/verification/runtime-backends.md,
// including the protocol facts a simpler fake would hide:
//   - t3_thread_list pages by cursor (default 50, at most 100) and reports
//     each thread's relationshipToParent (fork or subagent);
//   - t3_thread_read caps limit at 100;
//   - t3_thread_wait waits on the exact runId when given and on the latest
//     run by ordinal otherwise, blocking until that run is terminal or the
//     timeout passes;
//   - t3_thread_interrupt targets the latest active run and only requests
//     the stop: the run ends asynchronously, before the next call by default;
//   - archive is distinct from run end: the active run ends asynchronously;
//   - a send is committed before its reply, which dropReplyTools can lose;
//   - pendingRequestCount counts every pending runtime request, while the
//     pending-request tools see only user-input questions;
//   - two tool shapes (bin/fm-t3-mcp.mjs TOOL_SHAPES), chosen by the world's
//     toolShape, else $T3_FAKE_TOOL_SHAPE, else current. `current` is T3
//     0.1.7 and 0.1.8: one t3_pending_request tool taking an action, and no
//     t3_thread_configuration, whose read is t3_thread_configure without
//     modelSelection. `split` is T3 0.1.2: t3_pending_request_list, _read,
//     and _respond, t3_thread_configuration, and a t3_thread_configure whose
//     input schema requires modelSelection. A call to a tool the shape does
//     not offer fails as unknown_tool;
//   - two orchestrator_capabilities catalog shapes, chosen by the world's
//     catalogShape (tests/t3-fake-lib.sh sets it from $T3_FAKE_CATALOG_SHAPE),
//     else values. `values` is what
//     T3 0.1.2, 0.1.7, and 0.1.8 serve: each model option is {id, values,
//     default?}, a boolean's values [false, true], with no type or labels.
//     `descriptor` serves T3's provider option descriptors unconverted
//     ({id, label, type: select|boolean, options: [{id, label}]}). Providers
//     are defined as descriptors and converted the way T3's own
//     capabilityModelOption does; a world option that already carries values
//     is served as given. catalogLimit lists at most that many models per
//     provider and counts the rest in omittedModels, and a search argument
//     lists only the models whose id contains every search word, as T3's
//     short list and search do.
//
// Usage: t3-fake-server.mjs --case-file <file> --port-file <file> [--parent-pid <pid>]
// <case-file> holds the path of the current case directory. Every request
// re-reads <case-dir>/world.json, writes it back after a mutation, and appends
// one JSON line to <case-dir>/requests.jsonl, so a test can switch cases and
// edit the world between calls. World keys (all optional):
//   tokens (accepted bearers; sign-in appends), environmentId, serverVersion,
//   standardScopesOnly (as T3 0.1.2 does, a full-access decision refuses a
//   pairing code without T3's standard scope set, PAIR-OK-STD from the fake
//   CLI), rejectSendDispatch (that many t3_thread_send calls fail at
//   dispatch, and, as T3 does, each such request id is answered "was
//   previously rejected" from then on),
//   launchRequestId (false omits the optional launch id), refuseLaunchRetry
//   (refuse a repeated launch id after its first commit),
//   toolShape (current|split), tools (array of names; default the shape's
//   whole set), revoked (every /mcp call is 401),
//   sse (SSE replies), expiresIn (seconds), bindWorktree, bindInstance,
//   bindRuntimeMode, bindModel, bindOptions (override what a launch binds),
//   archiveKeepsRun (archive never ends the run), interruptStuck or
//   waitTimesOut (an interrupt never ends the run), queueAfterInterrupt
//   (text a queued run starts with once an interrupt lands), failTools
//   ({name: {code, message}}), dropTools ({name: count}: close the connection
//   without a reply or effect that many times), dropReplyTools ({name:
//   count}: apply the call, then close without a reply), emptyReplyTools
//   ({name: count}: answer 200 with an empty event stream and no effect, as a
//   server that shuts down cleanly before replying), rpcErrorTools ({name:
//   code}: apply the call once, then answer with a JSON-RPC error of that
//   code, as a server that failed after committing), committedErrorTools
//   ({name: code}: apply the call once, then answer with a tool error of that
//   code, as T3's catch-all orchestration_error after a commit; a null code
//   answers with text content only, as a tool handler that throws), waitCapMs (one
//   t3_thread_wait times out after at most this long), probePath (each log
//   line records whether it exists), catalogShape (values|descriptor),
//   catalogLimit, providers (the orchestrator_capabilities
//   catalog; default FAKE_PROVIDERS), projects ([{id, title, workspaceRoot,
//   defaultModelSelection, deletedAt}]), threads ({id: detail plus items,
//   runs, and runtimeRequests [{id, kind: user_input|approval, status,
//   questions}]}). An approval's activity item is an items entry {itemId,
//   type: "approval_request", status} the world keeps beside its request.
// Every per-tool key (failTools, dropTools, dropReplyTools, emptyReplyTools,
// rpcErrorTools, committedErrorTools) names the logical tool, which is also
// logged as `op`: t3_pending_request_<action> for a t3_pending_request call,
// t3_thread_configuration for a t3_thread_configure without modelSelection,
// and the tool's own name otherwise, so a case reads the same in both shapes.
// DELETE /mcp ends a session and is logged with the session id it names.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].slice(2)] = process.argv[i + 1];

const COMMON_TOOLS = [
  "t3_thread_launch", "t3_thread_send", "t3_thread_read", "t3_thread_wait", "t3_thread_interrupt",
  "t3_thread_organize", "t3_thread_list", "t3_thread_configure", "t3_project_list", "t3_project_create",
  "orchestrator_capabilities", "t3_environment_read",
];
const SHAPE_TOOLS = {
  current: [...COMMON_TOOLS, "t3_pending_request"],
  split: [...COMMON_TOOLS, "t3_thread_configuration", "t3_pending_request_list", "t3_pending_request_read", "t3_pending_request_respond"],
};
const shapeOf = (w) => w.toolShape ?? process.env.T3_FAKE_TOOL_SHAPE ?? "current";
const offeredTools = (w) => w.tools ?? SHAPE_TOOLS[shapeOf(w)] ?? [];
// Input schemas: split models 0.1.2, current models 0.1.7+.
const inputSchema = (w, name) =>
  name === "t3_thread_launch" && shapeOf(w) !== "split" && w.launchRequestId !== false ? { type: "object", properties: { clientRequestId: { type: "string" } } } :
  name === "t3_thread_configure" && shapeOf(w) === "split" ? { type: "object", required: ["modelSelection"] } : { type: "object" };
// The logical tool a call performs (see the header).
const logicalTool = (name, a) => {
  if (name === "t3_pending_request") return `t3_pending_request_${a?.action}`;
  if (name === "t3_thread_configure" && a?.modelSelection === undefined) return "t3_thread_configuration";
  return name;
};
const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const select = (id, values) => ({ id, label: id, type: "select", options: values.map((v) => ({ id: v, label: v })) });
const FAKE_PROVIDERS = [
  {
    providerInstanceId: "claudeAgent", driverKind: "claudeAgent", displayName: "Claude", constraints: [],
    models: ["claude-sonnet-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-haiku-5-5"].map((id) => ({
      id, label: id, options: [select("effort", ["low", "medium", "high", "xhigh", "max"]), { id: "fastMode", label: "Fast Mode", type: "boolean" }],
    })),
  },
  {
    providerInstanceId: "codex", driverKind: "codex", displayName: "Codex", constraints: [],
    models: ["gpt-5.6-sol", "gpt-6-luna"].map((id) => ({
      id, label: id, options: [select("reasoningEffort", ["low", "medium", "high", "xhigh"]), select("serviceTier", ["default", "priority"])],
    })),
  },
  {
    providerInstanceId: "grok", driverKind: "grok", displayName: "Grok", constraints: [],
    models: ["grok-4.7", "grok-model"].map((id) => ({ id, label: id, options: [select("reasoningEffort", ["low", "medium", "high", "xhigh"])] })),
  },
  {
    providerInstanceId: "muse", driverKind: "muse", displayName: "Muse", constraints: [],
    models: ["muse-spark-1.3", "muse-model"].map((id) => ({ id, label: id, options: [select("reasoningEffort", ["low", "medium", "high", "xhigh", "max"])] })),
  },
  {
    // T3 0.1.9's antigravity catalog: thinking_level, with xhigh only on some models.
    providerInstanceId: "antigravity", driverKind: "antigravity", displayName: "Antigravity", constraints: [],
    models: [
      ...["gemini-4-neon", "gemini-4-hydrogen"].map((id) => ({ id, label: id, options: [select("thinking_level", ["low", "medium", "high", "xhigh"])] })),
      ...["gemini-3.8-flash", "claude-opus-5-5"].map((id) => ({ id, label: id, options: [select("thinking_level", ["low", "medium", "high"])] })),
    ],
  },
];

const catalogShapeOf = (w) => w.catalogShape ?? "values";
// T3's capabilityModelOption: a descriptor's ids become its values.
const valuesOption = (d) => {
  if (Array.isArray(d.values)) return d;
  const def = d.type === "boolean" ? undefined : d.options?.find((c) => c.isDefault)?.id;
  return { id: d.id, values: d.type === "boolean" ? [false, true] : (d.options ?? []).map((c) => c.id), ...(def === undefined ? {} : { default: def }) };
};
const catalog = (w, search) => {
  const words = String(search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return (w.providers ?? FAKE_PROVIDERS).map((p) => {
    let models = p.models ?? [];
    if (words.length) models = models.filter((m) => words.every((word) => m.id.toLowerCase().includes(word)));
    const limit = Number.isInteger(w.catalogLimit) ? w.catalogLimit : models.length;
    const listed = models.slice(0, limit);
    const omitted = models.length - listed.length;
    return {
      ...p,
      models: listed.map((m) => (m.options && catalogShapeOf(w) === "values" ? { ...m, options: m.options.map(valuesOption) } : m)),
      ...(omitted ? { omittedModels: omitted } : {}),
    };
  });
};

const caseDir = () => readFileSync(args["case-file"], "utf8").trim();
const worldFile = () => path.join(caseDir(), "world.json");
const loadWorld = () => {
  try {
    return JSON.parse(readFileSync(worldFile(), "utf8"));
  } catch {
    return {};
  }
};
const saveWorld = (w) => writeFileSync(worldFile(), JSON.stringify(w));
const log = (w, entry) => {
  if (w.probePath) entry.probe = existsSync(w.probePath);
  appendFileSync(path.join(caseDir(), "requests.jsonl"), `${JSON.stringify(entry)}\n`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clients = new Map();
const codes = new Map();

function body(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
  });
}

function json(res, status, obj, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}

const err = (code, message) => ({ isError: true, structuredContent: { error: { code, message } }, content: [{ type: "text", text: message }] });
const ok = (data) => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const now = () => new Date().toISOString();

const pendingRequests = (t) => (t.runtimeRequests ?? []).filter((r) => r.status === "pending");

function detail(t) {
  const { items, runs, runtimeRequests, modelSelection, ...rest } = t;
  if (runtimeRequests) rest.pendingRequestCount = pendingRequests(t).length;
  return rest;
}

// Runs newest first; a run without an ordinal ranks by its array position.
const byOrdinal = (t) => (t.runs ?? []).map((r, i, all) => ({ r, o: r.ordinal ?? all.length - i })).sort((a, b) => b.o - a.o).map((x) => x.r);
const latestRun = (t) => byOrdinal(t)[0];
const latestActiveRun = (t) => byOrdinal(t).find((r) => ACTIVE.has(r.status));

function refreshThread(t) {
  const active = latestActiveRun(t);
  t.activeRunId = active?.runId ?? null;
  t.status = active?.status ?? latestRun(t)?.status ?? "idle";
}

function startRun(t, text) {
  const runId = `run:${randomUUID()}`;
  t.runs = t.runs ?? [];
  const ordinal = Math.max(0, ...byOrdinal(t).map((r, i, all) => r.ordinal ?? all.length - i)) + 1;
  t.runs.unshift({ runId, ordinal, status: "running", requestedAt: now(), startedAt: now(), completedAt: null });
  t.activeRunId = runId;
  t.status = "running";
  t.latestRunId = runId;
  t.items = t.items ?? [];
  t.items.push({ type: "user_message", status: "completed", text });
  return runId;
}

function endRun(t, run, status) {
  run.status = status;
  run.completedAt = now();
  delete run.stopRequested;
  if ((t.runs ?? []).length > 0) refreshThread(t);
}

// The asynchronous provider effects of an earlier interrupt or archive land
// before the next call (or wait poll), unless the world holds them back.
function settle(w) {
  let changed = false;
  for (const t of Object.values(w.threads ?? {})) {
    for (const run of t.runs ?? []) {
      if (!run.stopRequested || !ACTIVE.has(run.status)) continue;
      if (run.stopRequested === "interrupt" && (w.interruptStuck || w.waitTimesOut)) continue;
      if (run.stopRequested === "archive" && w.archiveKeepsRun) continue;
      endRun(t, run, "interrupted");
      changed = true;
      if (run.queueAfterInterrupt) startRun(t, run.queueAfterInterrupt);
    }
  }
  return changed;
}

const notFound = (id) => err("thread_not_found", `Thread ${id} is no longer available.`);

function listItem(x) {
  return {
    threadId: x.threadId, title: x.title, status: x.status, latestRunId: x.latestRunId ?? null,
    parentThreadId: x.parentThreadId ?? null, relationshipToParent: x.relationshipToParent ?? null,
  };
}

// Returns [result, changed].
async function callTool(w, name, a) {
  const fail = (w.failTools ?? {})[logicalTool(name, a)];
  if (fail) return [err(fail.code, fail.message), false];
  if (!offeredTools(w).includes(name)) return [err("unknown_tool", `no tool ${name}`), false];
  if (name === "t3_pending_request") {
    const { action, ...rest } = a;
    if (!["list", "read", "respond"].includes(action)) return [err("invalid_request", `unknown action ${action}`), false];
    return toolImpl(w, `t3_pending_request_${action}`, rest);
  }
  if (name === "t3_thread_configure" && a.modelSelection === undefined) {
    if (shapeOf(w) === "split") return [err("invalid_request", "modelSelection is required"), false];
    return toolImpl(w, "t3_thread_configuration", a);
  }
  return toolImpl(w, name, a);
}

async function toolImpl(w, name, a) {
  const threads = (w.threads = w.threads ?? {});
  const projects = (w.projects = w.projects ?? []);
  const t = a.threadId !== undefined ? threads[a.threadId] : undefined;
  switch (name) {
    case "t3_environment_read":
      return [ok({ environmentId: w.environmentId ?? "env-fake-1", serverVersion: w.serverVersion ?? "0.0.46-nightly.fake" }), false];
    case "orchestrator_capabilities":
      return [ok({ parentThreadId: null, runtimeMode: "full-access", interactionMode: "default", providers: catalog(w, a?.search) }), false];
    case "t3_project_list":
      return [ok({ projects, nextCursor: null }), false];
    case "t3_project_create": {
      if (projects.some((p) => !p.deletedAt && p.workspaceRoot === a.workspaceRoot)) return [err("invalid_request", "workspace already registered"), false];
      const p = { id: `mcp:proj-${randomUUID()}`, title: a.title, workspaceRoot: a.workspaceRoot, defaultModelSelection: null, deletedAt: null };
      projects.push(p);
      return [ok(p), true];
    }
    case "t3_thread_launch": {
      w.launchIds ??= {};
      if (a.clientRequestId && w.launchIds[a.clientRequestId]) {
        if (w.refuseLaunchRetry) return [err("invalid_request", "retry refused"), false];
        return [ok(w.launchIds[a.clientRequestId]), false];
      }
      const ws = a.workspaceStrategy ?? {};
      const id = `mcp:${randomUUID()}`;
      const sel = a.modelSelection ?? {};
      const modelSelection = {
        instanceId: w.bindInstance ?? sel.instanceId,
        model: w.bindModel ?? sel.model,
        ...(w.bindOptions !== undefined ? { options: w.bindOptions } : sel.options !== undefined ? { options: sel.options } : {}),
      };
      const n = {
        threadId: id, projectId: a.projectId, title: a.title, status: "idle", latestRunId: null, activeRunId: null,
        providerInstanceId: modelSelection.instanceId, model: modelSelection.model, modelSelection,
        runtimeMode: w.bindRuntimeMode ?? a.runtimeMode, interactionMode: a.interactionMode,
        branch: ws.branch ?? null, worktreePath: w.bindWorktree ?? (ws.type === "existing_worktree" ? ws.worktreePath : null),
        parentThreadId: null, relationshipToParent: null, pendingRequestCount: 0, archived: false, items: [], runs: [],
      };
      threads[id] = n;
      if (a.message) startRun(n, a.message);
      const out = { threadId: id, projectId: n.projectId, runId: n.activeRunId, status: n.status };
      if (a.clientRequestId) w.launchIds[a.clientRequestId] = out;
      return [ok(out), true];
    }
    case "t3_thread_send": {
      if (!t) return [notFound(a.threadId), false];
      if (t.archived) return [err("thread_not_sendable", `Thread ${a.threadId} is archived and cannot receive messages.`), false];
      w.requestIds = w.requestIds ?? {};
      w.rejectedRequestIds = w.rejectedRequestIds ?? {};
      const key = `${a.threadId}|${a.clientRequestId}`;
      const dispatchFailure = "Failed to dispatch orchestration command message.dispatch";
      if (a.clientRequestId && w.rejectedRequestIds[key]) {
        return [err("command_rejected", `Command ${a.clientRequestId} was previously rejected: ${w.rejectedRequestIds[key]}`), false];
      }
      if ((w.rejectSendDispatch ?? 0) > 0) {
        w.rejectSendDispatch -= 1;
        if (a.clientRequestId) w.rejectedRequestIds[key] = dispatchFailure;
        return [err("dispatch_failed", dispatchFailure), true];
      }
      if (a.clientRequestId && w.requestIds[key]) return [ok(w.requestIds[key]), false];
      let delivery = "steered";
      if (t.activeRunId) t.items.push({ type: "user_message", status: "completed", text: a.message });
      else {
        startRun(t, a.message);
        delivery = "started";
      }
      const out = { threadId: t.threadId, messageId: `msg:${randomUUID()}`, runId: t.activeRunId, status: "running", delivery };
      if (a.clientRequestId) w.requestIds[key] = out;
      return [ok(out), true];
    }
    case "t3_thread_read": {
      if (!t) return [notFound(a.threadId), false];
      if ((a.limit ?? 0) > 100) return [err("invalid_request", "limit must be <= 100"), false];
      // T3 pages forward from afterPosition (exclusive), oldest first.
      const matching = (t.items ?? []).map((it, position) => ({ ...it, position })).filter((it) => it.position > (a.afterPosition ?? -1));
      const items = matching.slice(0, a.limit ?? 50);
      const thread = { ...detail(t), itemCount: (t.items ?? []).length };
      return [ok({ thread, recentRuns: byOrdinal(t).slice(0, a.runLimit ?? 5), items, nextPosition: items.at(-1)?.position ?? null, hasMore: matching.length > items.length }), false];
    }
    case "t3_thread_list": {
      if ((a.limit ?? 0) > 100) return [err("invalid_request", "limit must be <= 100"), false];
      const wanted = a.statuses ? new Set(a.statuses) : null;
      const list = Object.values(threads)
        .filter((x) => x.projectId === a.projectId && (!wanted || wanted.has(x.status)))
        .filter((x) => a.includeSubagents !== false || x.relationshipToParent !== "subagent");
      const cursor = a.cursor ?? 0;
      const page = list.slice(cursor, cursor + (a.limit ?? 50));
      const nextCursor = cursor + page.length < list.length ? cursor + page.length : null;
      return [ok({ projectId: a.projectId, currentThreadId: null, threads: page.map(listItem), nextCursor, total: list.length }), false];
    }
    case "t3_thread_configuration": {
      if (!t) return [notFound(a.threadId), false];
      const modelSelection = t.modelSelection ?? { instanceId: t.providerInstanceId, model: t.model };
      return [ok({ threadId: t.threadId, modelSelection, runtimeMode: t.runtimeMode, interactionMode: t.interactionMode ?? "default" }), false];
    }
    case "t3_thread_configure": {
      if (!t) return [notFound(a.threadId), false];
      const sel = a.modelSelection ?? {};
      if ((t.runs ?? []).length && sel.instanceId && sel.instanceId !== t.providerInstanceId) {
        return [err("invalid_request", `Thread ${a.threadId} is bound to driver '${t.providerInstanceId}' and cannot switch to '${sel.instanceId}'.`), false];
      }
      if (sel.instanceId) t.providerInstanceId = sel.instanceId;
      t.model = sel.model;
      if (t.modelSelection) t.modelSelection = sel;
      return [ok({ sequence: 1 }), true];
    }
    case "t3_thread_wait":
      return [await waitRun(a), false];
    case "t3_thread_interrupt": {
      if (!t) return [notFound(a.threadId), false];
      const explicit = a.runId === undefined ? undefined : (t.runs ?? []).find((r) => r.runId === a.runId);
      if (a.runId !== undefined && !explicit) return [err("run_not_found", `Run ${a.runId} is not in thread ${a.threadId}.`), false];
      if (explicit && TERMINAL.has(explicit.status)) return [ok({ threadId: t.threadId, runId: explicit.runId, status: explicit.status }), false];
      const run = latestActiveRun(t);
      if (!run) {
        if (a.runId === undefined) return [ok({ threadId: t.threadId, runId: null, status: "no_active_run" }), false];
        return [err("thread_not_interruptible", `Run ${a.runId} is not interruptible.`), false];
      }
      if (a.runId !== undefined && run.runId !== a.runId) return [err("thread_not_interruptible", `Run ${a.runId} is not interruptible.`), false];
      run.stopRequested = "interrupt";
      if (w.queueAfterInterrupt) run.queueAfterInterrupt = w.queueAfterInterrupt;
      return [ok({ threadId: t.threadId, runId: run.runId, status: "interrupt_requested" }), true];
    }
    case "t3_thread_organize": {
      if (!t) return [notFound(a.threadId), false];
      if (a.action === "archive") {
        t.archived = true;
        const run = latestActiveRun(t);
        if (run) run.stopRequested = "archive";
        else if (t.activeRunId && !w.archiveKeepsRun) {
          // A hand-written thread whose run list does not name its active run.
          t.activeRunId = null;
          t.status = "interrupted";
        }
      }
      if (a.action === "unarchive") t.archived = false;
      return [ok({ threadId: t.threadId, action: a.action }), true];
    }
    case "t3_pending_request_list": {
      if (!t) return [notFound(a.threadId), false];
      return [ok({ requestIds: pendingRequests(t).filter((r) => r.kind === "user_input").map((r) => r.id) }), false];
    }
    case "t3_pending_request_read":
    case "t3_pending_request_respond": {
      if (!t) return [notFound(a.threadId), false];
      const q = pendingRequests(t).find((r) => r.id === a.requestId && r.kind === "user_input");
      if (!q) return [err("request_not_found", `Request ${a.requestId} is not a pending question in thread ${a.threadId}.`), false];
      if (name === "t3_pending_request_read") return [ok({ requestId: q.id, questions: q.questions ?? [] }), false];
      q.status = "resolved";
      q.answers = a.answers;
      return [ok({ sequence: 1 }), true];
    }
    default:
      return [err("unknown_tool", `no tool ${name}`), false];
  }
}

// t3_thread_wait: T3 selects the exact runId, else the latest run by ordinal,
// and resolves when that run is terminal or the timeout passes.
async function waitRun(a) {
  const deadline = Date.now() + Math.max(1, Math.min(a.timeoutMs ?? 600_000, loadWorld().waitCapMs ?? Infinity));
  for (;;) {
    const w = loadWorld();
    if (settle(w)) saveWorld(w);
    const t = (w.threads ?? {})[a.threadId];
    if (!t) return notFound(a.threadId);
    const run = a.runId === undefined ? latestRun(t) : (t.runs ?? []).find((r) => r.runId === a.runId);
    if (a.runId !== undefined && !run) return err("run_not_found", `Run ${a.runId} is not in thread ${a.threadId}.`);
    if (!run) return ok({ threadId: t.threadId, runId: null, status: "idle", timedOut: false });
    if (!ACTIVE.has(run.status)) return ok({ threadId: t.threadId, runId: run.runId, status: run.status, timedOut: false });
    if (Date.now() >= deadline) return ok({ threadId: t.threadId, runId: run.runId, status: run.status, timedOut: true });
    await sleep(25);
  }
}

async function mcp(req, res) {
  const w = loadWorld();
  const auth = (req.headers.authorization ?? "").replace(/^Bearer /, "");
  const msg = JSON.parse(await body(req));
  const op = msg.method === "tools/call" ? logicalTool(msg.params?.name, msg.params?.arguments) : undefined;
  const entry = { path: "/mcp", method: msg.method, tool: msg.params?.name, ...(op !== undefined && op !== msg.params?.name ? { op } : {}), arguments: msg.params?.arguments, auth, protocol: req.headers["mcp-protocol-version"] };
  if (w.revoked || !(w.tokens ?? []).includes(auth)) {
    log(w, { ...entry, status: 401 });
    return json(res, 401, { error: "invalid_token" });
  }
  if (msg.method === "tools/call" && (w.dropTools ?? {})[op] > 0) {
    w.dropTools[op]--;
    saveWorld(w);
    log(w, { ...entry, dropped: true });
    return req.socket.destroy();
  }
  if (msg.method === "tools/call" && (w.emptyReplyTools ?? {})[op] > 0) {
    w.emptyReplyTools[op]--;
    saveWorld(w);
    log(w, { ...entry, emptyReply: true });
    res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-fake" });
    return res.end();
  }
  let result;
  if (msg.method === "initialize") {
    result = { protocolVersion: msg.params.protocolVersion, serverInfo: { name: "t3", version: w.serverVersion ?? "0.0.46-nightly.fake" }, capabilities: { tools: {} } };
  } else if (msg.method === "notifications/initialized") {
    log(w, entry);
    res.writeHead(202);
    return res.end();
  } else if (msg.method === "tools/list") {
    result = { tools: offeredTools(w).map((name) => ({ name, inputSchema: inputSchema(w, name) })) };
  } else if (msg.method === "tools/call") {
    let changed = settle(w);
    let mutated;
    [result, mutated] = await callTool(w, msg.params.name, msg.params.arguments ?? {});
    changed = changed || mutated;
    // A wait re-reads the world while it blocks; never write back the stale copy.
    if (changed && msg.params.name !== "t3_thread_wait") saveWorld(w);
    if ((w.dropReplyTools ?? {})[op] > 0) {
      const fresh = loadWorld();
      fresh.dropReplyTools[op]--;
      saveWorld(fresh);
      log(fresh, { ...entry, replyDropped: true });
      return req.socket.destroy();
    }
    if ((w.rpcErrorTools ?? {})[op] !== undefined) {
      const fresh = loadWorld();
      const code = fresh.rpcErrorTools[op];
      delete fresh.rpcErrorTools[op];
      saveWorld(fresh);
      log(fresh, { ...entry, rpcError: code });
      return json(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code, message: "internal error" } }, { "mcp-session-id": "sess-fake" });
    }
    if ((w.committedErrorTools ?? {})[op] !== undefined) {
      const fresh = loadWorld();
      const code = fresh.committedErrorTools[op];
      delete fresh.committedErrorTools[op];
      saveWorld(fresh);
      log(fresh, { ...entry, committedError: code });
      const result = code === null ? { isError: true, content: [{ type: "text", text: "The operation could not be completed." }] } : err(code, "The operation could not be completed.");
      return json(res, 200, { jsonrpc: "2.0", id: msg.id, result }, { "mcp-session-id": "sess-fake" });
    }
  } else {
    return json(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } });
  }
  log(w, entry);
  const reply = { jsonrpc: "2.0", id: msg.id, result };
  const headers = { "mcp-session-id": "sess-fake" };
  if (w.sse) {
    res.writeHead(200, { "content-type": "text/event-stream", ...headers });
    return res.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
  }
  return json(res, 200, reply, headers);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  try {
    if (req.method === "POST" && url.pathname === "/mcp") return await mcp(req, res);
    if (req.method === "DELETE" && url.pathname === "/mcp") {
      log(loadWorld(), { path: url.pathname, method: "DELETE", session: req.headers["mcp-session-id"] ?? null, protocol: req.headers["mcp-protocol-version"] });
      res.writeHead(200);
      return res.end();
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/register") {
      const b = JSON.parse(await body(req));
      const id = `client-${randomBytes(4).toString("hex")}`;
      clients.set(id, b);
      log(loadWorld(), { path: url.pathname, client_name: b.client_name });
      return json(res, 201, { client_id: id });
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/decision") {
      const b = JSON.parse(await body(req));
      const w = loadWorld();
      const standard = b.decision?.code === "PAIR-OK-STD";
      log(w, { path: url.pathname, tag: b.decision?._tag, access: b.decision?.access, standard });
      if (b.decision?.code !== "PAIR-OK" && !standard) return json(res, 400, { error: "invalid_pairing" });
      if (w.standardScopesOnly && b.decision.access === "full-access" && !standard) {
        return json(res, 400, { error: "invalid_request", error_description: "That pairing code cannot grant this access, and it is now used up. Create one with the standard scopes, or choose Read only with a new code." });
      }
      const code = randomBytes(8).toString("hex");
      codes.set(code, { challenge: b.authorization.code_challenge, access: b.decision.access, standard });
      const to = new URL(b.authorization.redirect_uri);
      to.searchParams.set("code", code);
      to.searchParams.set("state", b.authorization.state);
      return json(res, 200, { redirectTo: to.href });
    }
    if (req.method === "POST" && url.pathname === "/oauth/mcp/token") {
      const b = new URLSearchParams(await body(req));
      const w = loadWorld();
      const entry = codes.get(b.get("code"));
      const challenge = createHash("sha256").update(b.get("code_verifier") ?? "").digest("base64url");
      log(w, { path: url.pathname, grant_type: b.get("grant_type"), pkce: Boolean(entry && entry.challenge === challenge) });
      if (!entry || entry.challenge !== challenge) return json(res, 400, { error: "invalid_grant" });
      const token = `tok-${randomBytes(12).toString("hex")}`;
      w.tokens = [...(w.tokens ?? []), token];
      saveWorld(w);
      return json(res, 200, { access_token: token, token_type: "Bearer", expires_in: w.expiresIn ?? 2592000, scope: entry.standard ? "orchestration:read orchestration:operate standard:fake" : "orchestration:read orchestration:operate" });
    }
    json(res, 404, { error: "not_found" });
  } catch (e) {
    json(res, 500, { error: String(e) });
  }
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(args["port-file"], String(server.address().port));
});

if (args["parent-pid"]) {
  setInterval(() => {
    try {
      process.kill(Number(args["parent-pid"]), 0);
    } catch {
      process.exit(0);
    }
  }, 500).unref();
}
