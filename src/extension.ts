// Purpose: Run session PTY tasks with local interactive terminal input.
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { suppressDebug } from "./debug-guard.ts";
import { ShellScreen } from "./shell-screen.ts";
import { TaskRegistry, type ShellTask } from "./task-registry.ts";

const LOGGING = ["PI_TUI_WRITE_LOG", "PI_TUI_DEBUG", "PI_TUI_DEBUG_REDRAW"];
const CHAT_ROWS = 2;
// Fullscreen Pi reserves scroll keys for the transcript unless an overlay owns focus.
const shellView: Parameters<ExtensionUIContext["custom"]>[1] = {
  overlay: true,
  overlayOptions: { anchor: "bottom-center", width: "100%", maxHeight: "100%", margin: { top: CHAT_ROWS } },
};
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });
const statusResult = (status: string) => result(`Shell status: ${status}.`);
export default function extension(pi: ExtensionAPI) {
  let registry = new TaskRegistry();
  let busy = false;
  const pending = new Map<string, { task: ShellTask; generation: number; owner: TaskRegistry; ctx: ExtensionContext }>();
  const focused = new WeakMap<ShellTask, number>();
  const completions = new Map<ShellTask, { owner: TaskRegistry; eligible: boolean; content?: string }>();
  function deliverCompletions() {
    if (busy) return;
    for (const [task, delivery] of completions) {
      if (delivery.owner !== registry) { completions.delete(task); continue; }
      if (task.active || !delivery.eligible || delivery.content === undefined) continue;
      // Mark before calling the void SDK API: retries could duplicate a persisted message.
      completions.delete(task);
      try { pi.sendMessage({
        customType: "shell-completion",
        content: delivery.content,
        display: true,
        details: undefined,
      }, { triggerTurn: true, deliverAs: "followUp" }); } catch { /* No retry: the host may have accepted the message before throwing. */ }
    }
  }
  function drain() {
    if (busy) return;
    deliverCompletions();
    for (const [id, item] of pending) {
      pending.delete(id);
      if (item.owner !== registry || registry.get(id) !== item.task || item.task.pendingPrompt()?.id !== item.generation || focused.get(item.task) === item.generation || !available(item.ctx) || logging()) continue;
      busy = true;
      void focus(item.task, item.ctx, undefined, true).catch(() => {}).finally(() => { busy = false; drain(); });
      break;
    }
  }
  let closeActive: (() => void) | undefined;
  pi.registerFlag("interactive-shell-bash", { type: "boolean", default: false, description: "Route ALL agent bash calls through the interactive PTY" });
  pi.registerFlag("interactive-shell-timeout", { type: "string", default: "0", description: "Optional task deadline in seconds; 0 disables it" });
  pi.registerFlag("interactive-shell-lease", { type: "string", default: "0", description: "Unused compatibility flag" });
  const available = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI && process.stdin.isTTY && process.stdout.isTTY && process.platform === "linux";
  const logging = () => LOGGING.some(key => Boolean(process.env[key]));
  async function focus(task: ShellTask, ctx: ExtensionContext, signal?: AbortSignal, automatic = false) {
    let restoreDebug: (() => void) | undefined;
    let screen: ShellScreen | undefined;
    let cancellation: Promise<void> | undefined;
    let closing = false;
    let close = () => {};
    const cancel = () => { cancellation ??= task.stop(); close(); };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await ctx.ui.custom<void>((tui, theme, _keys, done) => {
        restoreDebug = suppressDebug(tui);
        close = () => { if (closing) return; closing = true; done(); };
        closeActive = close;
        screen = new ShellScreen({
          cancel, close, detach: close,
          input: data => task.input(data),
          resize: (columns, rows) => task.resize(columns, rows),
        }, () => tui.requestRender(), () => Math.max(1, (tui.terminal?.rows ?? 24) - CHAT_ROWS), (role, text) => theme.fg?.(role, text) ?? text);
        screen.start(task.id, task.command);
        task.attach(event => {
          if (closing) return;
          if (event.type === "done") screen?.finish(task.status);
          else if (screen?.event(event) && event.type === "prompt") focused.set(task, event.id!);
        });
        if (!task.active) screen.finish(task.status);
        if (signal?.aborted) queueMicrotask(cancel);
        return screen;
      }, shellView);
    } finally {
      closing = true;
      signal?.removeEventListener("abort", cancel);
      task.detach(); screen?.dispose(); restoreDebug?.(); closeActive = undefined;
      await cancellation;
    }
  }
  async function readOutput(task: ShellTask, ctx: ExtensionContext) {
    let output = task.read();
    let lines: string[] = [];
    let restoreDebug: (() => void) | undefined;
    try {
      await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
        restoreDebug = suppressDebug(tui);
        let closed = false;
        const close = () => { if (!closed) { closed = true; done(); } };
        closeActive = close;
        let offset = Infinity, pageSize = 1, lastOffset = 0, wrappedWidth = 0;
        return {
          invalidate() { wrappedWidth = 0; },
          handleInput(data: string) {
            if (closed || isKeyRelease(data)) return;
            if (matchesKey(data, "escape") || matchesKey(data, "ctrl+]")) { close(); return; }
            const current = Math.min(offset, lastOffset);
            if (matchesKey(data, "up")) offset = current - 1;
            else if (matchesKey(data, "down")) offset = current + 1;
            else if (matchesKey(data, "pageUp")) offset = current - pageSize;
            else if (matchesKey(data, "pageDown")) offset = current + pageSize;
            else if (matchesKey(data, "home")) offset = 0;
            else if (matchesKey(data, "end")) offset = Infinity;
            else return;
            offset = Math.max(0, offset);
            tui.requestRender();
          },
          render(width: number) {
            if (closed) return [];
            const w = Math.max(1, width);
            const rows = Math.max(1, (tui.terminal?.rows ?? 24) - CHAT_ROWS);
            if (wrappedWidth !== w) {
              lines = wrapTextWithAnsi(output || "(No retained output)", w);
              wrappedWidth = w;
            }
            pageSize = Math.max(1, rows - 2);
            lastOffset = Math.max(0, lines.length - pageSize);
            const start = Math.min(offset, lastOffset), end = Math.min(start + pageSize, lines.length);
            const body = lines.slice(start, end);
            if (rows > 1) body.unshift(`Task output: ${task.id} · ${start + 1}–${end}/${lines.length}`);
            if (rows > 2) body.push("↑/↓ PgUp/PgDn: scroll | Home/End: jump | Esc: close");
            return body.map(line => truncateToWidth(line, w));
          },
        };
      }, shellView);
    } finally {
      output = "";
      lines = [];
      restoreDebug?.();
      closeActive = undefined;
    }
  }
  async function run(command: string, timeout: number | undefined, background: boolean, ctx: ExtensionContext, signal?: AbortSignal, local = false) {
    if (!available(ctx)) return statusResult("unavailable");
    if (logging()) return statusResult("logging-blocked");
    if (busy) return statusResult("busy");
    const seconds = timeout ?? Number(pi.getFlag("interactive-shell-timeout"));
    const lease = 0;
    if (typeof command !== "string" || !command || command.length > 8192 || command.includes("\0") || !Number.isFinite(seconds) || seconds < 0 || seconds > 3600 || !Number.isFinite(lease) || lease < 0 || lease > 120) return statusResult("invalid-request");
    if (signal?.aborted) return statusResult("cancelled");
    busy = true;
    const owner = registry;
    let task: ShellTask | undefined;
    try {
      if (signal?.aborted || registry !== owner || logging()) return statusResult("cancelled");
      let notified = false;
      task = owner.start(command, ctx.cwd, seconds, lease, (waiting, needsInput) => {
        if (!needsInput) { pending.delete(waiting.id); ctx.ui.setStatus?.(`shell-${waiting.id}`, undefined); return; }
        if (owner !== registry) return;
        const prompt = waiting.pendingPrompt();
        if (!prompt) return;
        ctx.ui.setStatus?.(`shell-${waiting.id}`, `Task ${waiting.id}: ${prompt.text} | /shell-attach ${waiting.id}`);
        if (focused.get(waiting) !== prompt.id) {
          pending.set(waiting.id, { task: waiting, generation: prompt.id, owner, ctx });
          queueMicrotask(drain);
        }
        if (notified) return;
        notified = true;
        ctx.ui.notify(`Waiting for your input. Task ${waiting.id}. Program-provided request: ${prompt.text}. Run /shell-attach ${waiting.id}. Input remains available until the task exits.`, "warning");
      });
      if (!task) return statusResult("task-limit");
      completions.set(task, { owner, eligible: background || local });
      void task.done.then(() => {
        const delivery = completions.get(task!);
        if (delivery) delivery.content = `Shell task completed\n${JSON.stringify({ id: task!.id, status: task!.status, exitCode: task!.exitCode ?? null })}\nOutput:\n${task!.read()}`;
        ctx.ui.setStatus?.(`shell-${task!.id}`, undefined);
        deliverCompletions();
      });
      if (!background) await focus(task, ctx, signal);
      const delivery = completions.get(task);
      if (delivery && !background && !local) {
        if (["running", "waiting-for-user"].includes(task.status)) delivery.eligible = true;
        else {
          // Broker status arrives before child close; a terminal tool result owns delivery.
          completions.delete(task);
          await task.done;
        }
      }
      return result(JSON.stringify(task.summary()) + `\nOutput:\n${task.read()}`);
    } catch {
      if (task) { const delivery = completions.get(task); if (delivery) delivery.eligible = true; await task.stop(); }
      return statusResult("error");
    } finally { busy = false; drain(); }
  }
  const parameters = Type.Object({
    command: Type.String({ description: "Exact bash command, including SSH or su login commands." }),
    timeout: Type.Optional(Type.Number({ minimum: 0, maximum: 3600 })),
    background: Type.Optional(Type.Boolean({ description: "Return task receipt immediately after launch; launch receipt is not readiness; pending prompts auto-open local masked input." })),
  });
  pi.registerTool({
    name: "interactive_shell", label: "Session shell", description: "Run a command immediately in an interactive Linux PTY. Local input passes directly to the process. Esc stops; Ctrl+] detaches. No default timeout. Output reaches the model. Background prompts open locally; use /shell-attach ID to reconnect. Never request credentials in chat.", parameters,
    execute: async (_id, args, signal, _update, ctx) => run(args.command, args.timeout, args.background ?? false, ctx, signal),
  });
  pi.registerTool({
    name: "shell_task", label: "Shell task", description: "List, query, read bounded output, or stop session-owned tasks. Input requires local /shell-attach; never request secrets in chat.",
    parameters: Type.Object({ action: Type.Union([Type.Literal("list"), Type.Literal("status"), Type.Literal("read"), Type.Literal("stop")]), id: Type.Optional(Type.String()) }),
    execute: async (_id, args) => {
      try {
        if (args.action === "list") return result(JSON.stringify(registry.list()));
        const task = registry.get(args.id ?? "");
        if (!task) return statusResult("not-found");
        if (args.action === "stop") await task.stop();
        return result(JSON.stringify(task.summary()) + `\nOutput:\n${task.read()}`);
      } catch { return statusResult("error"); }
    },
  });
  for (const [name, background] of [["shell", false], ["shell-bg", true]] as const) {
    pi.registerCommand(name, { description: `Run ${background ? "background" : "foreground"} command`, handler: async (command, ctx) => {
      const response = await run(command, undefined, background, ctx, ctx.signal, true);
      // Do not copy visible command output to notifications.
      const text = response.content[0].text;
      ctx.ui.notify(text.startsWith("{") ? text.split("\n")[0] : text, "info");
    } });
  }
  function resolveTask(id: string, command: string, ctx: ExtensionContext): ShellTask | undefined {
    const prefix = id.trim().toLowerCase();
    if (!prefix) { ctx.ui.notify(`Usage: /${command} ID (full ID or unique prefix from /shell-tasks)`, "info"); return; }
    const matches = registry.list().filter(task => task.id.toLowerCase().startsWith(prefix));
    if (matches.length > 1) { ctx.ui.notify("Ambiguous shell task ID prefix. Use a longer prefix or full ID from /shell-tasks.", "info"); return; }
    const task = matches.length === 1 ? registry.get(matches[0].id) : undefined;
    if (!task) ctx.ui.notify("Shell task not found. Use /shell-tasks to see retained tasks.", "info");
    return task;
  }
  function shellViewAvailable(ctx: ExtensionContext) {
    if (!available(ctx)) ctx.ui.notify("Shell views require Pi's interactive Linux terminal.", "warning");
    else if (logging()) ctx.ui.notify("Shell view blocked by Pi TUI debug logging. Unset PI_TUI_WRITE_LOG, PI_TUI_DEBUG, and PI_TUI_DEBUG_REDRAW before opening it.", "warning");
    else if (busy) ctx.ui.notify("Shell view busy. Close or detach the current shell view before opening another.", "info");
    else return true;
    return false;
  }
  pi.registerCommand("shell-tasks", { description: "List session task IDs and status without output", handler: async (_args, ctx) => {
    if (!available(ctx)) return;
    const rows = registry.list().map(task => `${task.id}  ${task.status}${task.exitCode === undefined ? "" : ` (exit ${task.exitCode})`}`);
    ctx.ui.notify(rows.length ? rows.join("\n") : "No retained shell tasks.", "info");
  } });
  pi.registerCommand("shell-stop", { description: "Stop and reap a session task by full ID or unique prefix", handler: async (id, ctx) => {
    if (!available(ctx)) return;
    const task = resolveTask(id, "shell-stop", ctx);
    if (!task) return;
    await task.stop();
    ctx.ui.notify(`Shell task ${task.id}: ${task.status}`, "info");
  } });
  pi.registerCommand("shell-attach", { description: "Focus an active task by full ID or unique prefix; Ctrl+] detaches", handler: async (id, ctx) => {
    if (!shellViewAvailable(ctx)) return;
    const task = resolveTask(id, "shell-attach", ctx);
    if (!task) return;
    if (!task.active || !["running", "waiting-for-user"].includes(task.status)) {
      ctx.ui.notify(`Shell task ${task.id} is not running (${task.status}). View retained output with /shell-read ${task.id}.`, "info");
      return;
    }
    busy = true;
    ctx.ui.setStatus?.(`shell-${task.id}`, undefined);
    try { await focus(task, ctx); } catch { ctx.ui.notify("Shell screen unavailable", "error"); } finally { busy = false; drain(); }
  } });
  pi.registerCommand("shell-read", { description: "View retained task output locally by full ID or unique prefix", handler: async (id, ctx) => {
    if (!shellViewAvailable(ctx)) return;
    const task = resolveTask(id, "shell-read", ctx);
    if (!task) return;
    busy = true;
    try { await readOutput(task, ctx); } catch { ctx.ui.notify("Shell output view unavailable", "error"); } finally { busy = false; drain(); }
  } });
  pi.on("session_start", async () => {
    pending.clear();
    completions.clear();
    closeActive?.();
    const previous = registry;
    registry = new TaskRegistry();
    const cleanup = previous.shutdown();
    if (pi.getFlag("interactive-shell-bash") === true) {
      const original = createBashTool(process.cwd());
      pi.registerTool({ name: "bash", label: "Interactive bash", description: "All bash calls use the interactive Linux PTY; terminal input is forwarded directly.", parameters: original.parameters,
        execute: async (_id, args, signal, _update, ctx) => run(args.command, args.timeout, false, ctx, signal) });
    }
    await cleanup;
  });
  pi.on("session_shutdown", async () => {
    pending.clear();
    completions.clear();
    closeActive?.();
    const old = registry;
    registry = new TaskRegistry();
    await old.shutdown();
  });
}
