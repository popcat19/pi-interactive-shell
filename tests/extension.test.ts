// Purpose: Verify immediate launch, automatic completion, input passthrough, and session cleanup.
import assert from "node:assert/strict";
import test from "node:test";
import extension from "../src/extension.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, ExtensionUIContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { TaskRegistry } from "../src/task-registry.ts";

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function wait(condition: () => boolean) {
  for (let i = 0; i < 300 && !condition(); i++) await pause(10);
  assert(condition());
}

function fixture() {
  const tools = new Map<string, ToolDefinition>(), handlers = new Map<string, () => Promise<void>>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const flags = new Map<string, unknown>(), messages: unknown[] = [], notifications: string[] = [];
  const views: Parameters<ExtensionUIContext["custom"]>[1][] = [];
  let screen: (Component & Required<Pick<Component, "handleInput">>) | undefined, mounts = 0;
  const debug = () => {};
  const tui = { onDebug: debug, requestRender() {}, terminal: { columns: 100, rows: 40 } };
  extension({
    registerTool(tool: ToolDefinition) { tools.set(tool.name, tool); },
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
    registerFlag(name: string, options: { default: unknown }) { flags.set(name, options.default); },
    getFlag(name: string) { return flags.get(name); },
    on(name: string, handler: () => Promise<void>) { handlers.set(name, handler); },
    sendMessage(message: unknown) { messages.push(message); },
  } as unknown as ExtensionAPI);
  const ctx = { mode: "tui", hasUI: true, cwd: "/tmp", ui: {
    notify(message: string) { notifications.push(message); }, setStatus() {},
    custom(factory: Function, options: Parameters<ExtensionUIContext["custom"]>[1]) { return new Promise(resolve => {
      views.push(options);
      screen = factory(tui, {}, {}, resolve); mounts++; screen!.render(100);
    }); },
  } } as unknown as ExtensionCommandContext;
  const execute = (command: string, background = false, signal?: AbortSignal, timeout?: number) => tools.get("interactive_shell")!.execute("test", { command, background, timeout }, signal, undefined, ctx);
  const command = (name: string, args = "") => commands.get(name)!.handler(args, ctx);
  return { tools, handlers, flags, messages, notifications, execute, command, ctx, tui, debug, views, screen: () => screen!, mounts: () => mounts };
}

test("non-TUI calls remain unavailable", async () => {
  const f = fixture();
  const result = await f.tools.get("interactive_shell")!.execute("t", { command: "true" }, undefined, undefined, { mode: "rpc", hasUI: true } as ExtensionContext);
  assert(JSON.stringify(result).includes("unavailable"));
  assert(!f.tools.has("bash"));
});

async function withLocalFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const descriptors = [process.stdin, process.stdout].map(stream => Object.getOwnPropertyDescriptor(stream, "isTTY"));
  for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  const f = fixture();
  try {
    await f.handlers.get("session_start")!();
    await run(f);
  } finally {
    await f.handlers.get("session_shutdown")!();
    [process.stdin, process.stdout].forEach((stream, index) => {
      if (descriptors[index]) Object.defineProperty(stream, "isTTY", descriptors[index]!); else Reflect.deleteProperty(stream, "isTTY");
    });
  }
}

test("interactive lifecycle launches without approval and closes without confirmation", () => withLocalFixture(async f => {
  assert.equal(f.flags.get("interactive-shell-timeout"), "0");
  for (const code of [0, 7]) {
    const before = f.mounts();
    const result = await f.execute(`printf 'output\\n'; exit ${code}`);
    assert.equal(f.mounts(), before + 1);
    assert.equal(f.views.at(-1)?.overlay, true);
    assert(JSON.stringify(result).includes(`\\"exitCode\\":${code}`));
    assert(!JSON.stringify(result).includes("output?"));
    assert.equal(f.messages.length, 0);
    assert.equal(f.tui.onDebug, f.debug);
  }
  const run = f.execute("stty -echo; printf 'Password: '; read -r x; test \"$x\" = synthetic-only");
  await wait(() => f.screen().render(100).some(line => line.trim() === "Password:"));
  f.screen().handleInput("synthetic-only"); f.screen().handleInput("\r");
  const result = await run;
  assert(JSON.stringify(result).includes("completed")); assert(!JSON.stringify(result).includes("synthetic-only"));
  const cancelled = f.execute("sleep 30");
  assert(JSON.stringify(await f.execute("true")).includes("busy"));
  f.screen().handleInput("\x1b");
  assert(JSON.stringify(await cancelled).includes("cancelled"));
  const controller = new AbortController();
  const aborted = f.execute("sleep 30", false, controller.signal); controller.abort();
  assert(JSON.stringify(await aborted).includes("cancelled"));
  const detached = f.execute("sleep .2; printf detached"); f.screen().handleInput("\x1d"); await detached;
  await wait(() => f.messages.length === 1);
  await f.execute("printf background", true);
  await wait(() => f.messages.length === 2);
  assert(JSON.stringify(f.messages).includes("background"));
  const timed = await f.execute("sleep 30", false, undefined, 0.2);
  assert(JSON.stringify(timed).includes("timeout"));
  const prior = process.env.PI_TUI_WRITE_LOG;
  process.env.PI_TUI_WRITE_LOG = "blocked";
  try { assert(JSON.stringify(await f.execute("true")).includes("logging-blocked")); }
  finally { if (prior === undefined) delete process.env.PI_TUI_WRITE_LOG; else process.env.PI_TUI_WRITE_LOG = prior; }
}));

async function taskId(f: ReturnType<typeof fixture>, command: string, background = false): Promise<string> {
  const response = await f.execute(command, background);
  assert(response.content[0].type === "text");
  return JSON.parse(response.content[0].text.split("\n")[0]).id;
}

test("local task commands list readable rows and explain unavailable attaches", () => withLocalFixture(async f => {
  await f.command("shell-tasks");
  assert.equal(f.notifications.at(-1), "No retained shell tasks.");
  const completed = await taskId(f, "printf 'not in task rows'; exit 7");
  const running = await taskId(f, "sleep 30", true);
  await f.command("shell-tasks");
  assert.deepEqual(f.notifications.at(-1)?.split("\n"), [`${completed}  failed (exit 7)`, `${running}  running`]);

  const before = f.mounts();
  await f.command("shell-attach", " ");
  assert.match(f.notifications.at(-1)!, /Usage: \/shell-attach ID/);
  await f.command("shell-attach", "missing");
  assert.match(f.notifications.at(-1)!, /not found.*\/shell-tasks/);
  await f.command("shell-attach", completed);
  assert(f.notifications.at(-1)?.includes(`View retained output with /shell-read ${completed}`));
  assert.equal(f.mounts(), before);

  const original = process.env.PI_TUI_DEBUG;
  process.env.PI_TUI_DEBUG = "1";
  try {
    await f.command("shell-attach", running);
    assert.match(f.notifications.at(-1)!, /blocked by Pi TUI debug logging/);
    await f.command("shell-read", completed);
    assert.match(f.notifications.at(-1)!, /blocked by Pi TUI debug logging/);
    assert.equal(f.mounts(), before);
  } finally { if (original === undefined) delete process.env.PI_TUI_DEBUG; else process.env.PI_TUI_DEBUG = original; }

  const attached = f.command("shell-attach", ` ${running.slice(0, 12).toUpperCase()} `);
  assert.equal(f.mounts(), before + 1);
  assert.notEqual(f.tui.onDebug, f.debug);
  await f.command("shell-attach", running);
  assert.match(f.notifications.at(-1)!, /busy.*Close or detach/);
  f.screen().handleInput("\x1d");
  await attached;
  assert.equal(f.tui.onDebug, f.debug);
  const reattached = f.command("shell-attach", running.toUpperCase());
  assert.equal(f.mounts(), before + 2);
  f.screen().handleInput("\x1d");
  await reattached;
  await f.command("shell-stop", running.slice(0, 12).toUpperCase());
  assert.equal(f.notifications.at(-1), `Shell task ${running}: cancelled`);
  await f.command("shell-stop", running);
  assert.equal(f.notifications.at(-1), `Shell task ${running}: cancelled`);

  const reading = f.command("shell-read", completed);
  assert(f.screen().render(100).includes("not in task rows"));
  f.screen().handleInput("\x1b");
  await reading;
}));

test("local task commands reject ambiguous IDs without selecting a task", t => withLocalFixture(async f => {
  const ids = ["abcd0000-0000-4000-8000-000000000000", "abcd0001-0000-4000-8000-000000000000"];
  const mock = t.mock.method(TaskRegistry.prototype, "list", () => ids.map(id => ({ id, status: "running" })));
  try {
    for (const command of ["shell-attach", "shell-stop", "shell-read"]) {
      await f.command(command, "ABCD");
      assert.match(f.notifications.at(-1)!, /Ambiguous shell task ID prefix.*longer prefix or full ID/);
    }
    assert.equal(f.mounts(), 0);
  } finally { mock.mock.restore(); }
}));

test("shell-read scrolls a local snapshot and never sends input to the task", () => withLocalFixture(async f => {
  const id = await taskId(f, "printf 'line-%s\\n' {1..20}; read -r input; printf 'unexpected-input'", true);
  const read = async () => {
    const response = await f.tools.get("shell_task")!.execute("status", { action: "read", id }, undefined, undefined, f.ctx);
    assert(response.content[0].type === "text");
    return response.content[0].text;
  };
  for (let i = 0; i < 300 && !(await read()).includes("line-20"); i++) await pause(10);
  assert.match(await read(), /line-20/);
  f.tui.terminal.rows = 8;
  const notifications = f.notifications.length;
  const command = f.command("shell-read", id.slice(0, 12).toUpperCase());
  assert.equal(f.views.at(-1)?.overlay, true);
  const viewer = f.screen();
  assert.notEqual(f.tui.onDebug, f.debug);
  const render = () => viewer.render(100);
  assert(render()[0].includes(id));
  assert(render().includes("line-20"));
  assert(render().length <= f.tui.terminal.rows);
  viewer.handleInput("\x1b[H");
  assert(render().includes("line-1"));
  assert(!render().includes("line-20"));
  viewer.handleInput("\x1b[6~");
  assert(render().includes("line-5"));
  viewer.handleInput("\x1b[A");
  assert(render().includes("line-4"));
  viewer.handleInput("\x1b[F");
  assert(render().includes("line-20"));
  viewer.handleInput("do-not-forward");
  viewer.handleInput("\r");
  viewer.handleInput("\x1b");
  await command;
  assert.equal(f.tui.onDebug, f.debug);
  assert.equal(f.notifications.length, notifications);
  assert.equal(f.messages.length, 0);
  const current = await read();
  assert.match(current, /"status":"running"/);
  assert(!current.includes("do-not-forward"));
  assert(!current.includes("unexpected-input"));

  const again = f.command("shell-read", id);
  await f.handlers.get("session_shutdown")!();
  await again;
  assert.equal(f.tui.onDebug, f.debug);
  assert.equal(f.messages.length, 0);
}));
