// Purpose: Verify interactive PTY screen input, rendering, and task lifecycle controls.
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ShellScreen, type ScreenActions } from "../src/shell-screen.ts";

function fixture(currentHeight = () => 22) {
  const input: string[] = [], cancelled: string[] = [], closed: string[] = [], detached: string[] = [], sizes: number[][] = [];
  const screen = new ShellScreen({ input: value => input.push(value), cancel: () => cancelled.push("stop"), close: () => closed.push("close"), detach: () => detached.push("detach"), resize: (columns, rows) => sizes.push([columns, rows]) }, () => {}, currentHeight);
  screen.start("test-task");
  return { screen, input, cancelled, closed, detached, sizes };
}

test("input is always forwarded without a detected prompt", () => {
  const f = fixture();
  try {
    f.screen.handleInput("ssh login"); f.screen.handleInput("\r"); f.screen.handleInput("synthetic-password"); f.screen.handleInput("\r");
    assert.deepEqual(f.input, ["ssh login", "\r", "synthetic-password", "\r"]);
  } finally { f.screen.dispose(); }
});

test("terminal controls pass through and Esc stops while Ctrl+] detaches", () => {
  const f = fixture();
  try {
    f.screen.handleInput("\x03"); f.screen.handleInput("\x04");
    assert.deepEqual(f.input, ["\x03", "\x04"]);
    f.screen.handleInput("\x1b"); f.screen.handleInput("\x1d");
    assert.deepEqual(f.cancelled, ["stop"]); assert.deepEqual(f.detached, ["detach"]);
  } finally { f.screen.dispose(); }
});

test("output strips carriage-return artifacts and retains exact printable text", () => {
  const f = fixture();
  try {
    f.screen.event({ type: "output", text: "日本語\r\ncafé e\u0301 👩‍💻\r\n\x1b[2J\u009b2J\u202e" });
    const output = f.screen.render(80).join("\n");
    assert(output.includes("日本語\ncafé e\u0301 👩‍💻\n"));
    assert.doesNotMatch(output, /[\r\x1b\u009b\u202e]/);
  } finally { f.screen.dispose(); }
});

test("launch command stays visible alongside SSH prompts", () => {
  const f = fixture();
  try {
    f.screen.start("test-task", "ssh -t popcat19-thinkpad1.local 'su -'");
    f.screen.event({ type: "prompt", id: 1, text: "Password:" });
    const rendered = f.screen.render(100).join("\n");
    assert(rendered.includes("Running command: ssh -t popcat19-thinkpad1.local 'su -'"));
    assert(rendered.includes("Input requested by command: Password:"));
    f.screen.start("test-task", "printf '\x1b[2J'\nexit");
    const safe = f.screen.render(100).join("\n");
    assert(!safe.includes("\x1b"));
    assert(safe.includes("\\u001b"));
  } finally { f.screen.dispose(); }
});

test("SSH prompt context is shown without gating input", () => {
  const f = fixture();
  try {
    f.screen.event({ type: "prompt", id: 1, text: "Password for 日本語:" });
    assert(f.screen.render(80).join("\n").includes("Password for 日本語:"));
    f.screen.handleInput("synthetic-secret"); f.screen.handleInput("\r");
    assert.deepEqual(f.input, ["synthetic-secret", "\r"]);
  } finally { f.screen.dispose(); }
});

test("completion closes without an acknowledgement key", () => {
  const f = fixture();
  try {
    f.screen.finish("completed"); f.screen.handleInput("\r");
    assert.deepEqual(f.closed, ["close"]); assert.deepEqual(f.input, []);
  } finally { f.screen.dispose(); }
});

test("resize dimensions are sent to the child PTY and rendering stays bounded", () => {
  const f = fixture();
  try {
    f.screen.render(40); f.screen.render(40); f.screen.render(20);
    assert.deepEqual(f.sizes, [[40, 19], [20, 19]]);
    f.screen.event({ type: "output", text: Array.from({ length: 80 }, (_, i) => `line-${i}`).join("\n") });
    for (const width of [1, 10, 40, 80]) assert(f.screen.render(width).every(line => visibleWidth(line) <= width));
    for (let i = 0; i < 100; i++) f.screen.handleInput("\x1b[5~"); assert(f.screen.render(80).join("\n").includes("line-0"));
  } finally { f.screen.dispose(); }
});

test("long commands cannot consume the prompt, output, or controls", () => {
  let height = 6;
  const f = fixture(() => height);
  try {
    f.screen.start("test-task", `echo ${"word ".repeat(1000)}`);
    f.screen.event({ type: "output", text: "Live output" });
    f.screen.event({ type: "prompt", id: 1, text: `Password: ${"extra ".repeat(30)}` });
    const lines = f.screen.render(42);
    assert.equal(lines.length, 6);
    assert.match(lines[0]!, /^Running command:/);
    assert.match(lines[1]!, /…$/);
    assert.match(lines[2]!, /^Task test-task/);
    assert.match(lines[3]!, /Password:/);
    assert.equal(lines[4], "Live output");
    assert.match(lines[5]!, /Esc: stop.*Ctrl\+\]: detach/);
    assert.deepEqual(f.sizes, [[42, 1]]);

    height = 3;
    const small = f.screen.render(24);
    assert.match(small[0]!, /^Input: Password:/);
    assert.equal(small[1], "Live output");
    assert.match(small[2]!, /Esc stop.*\^\] detach/);
    height = 1;
    assert.match(f.screen.render(24).join("\n"), /^Input: Password/);
    height = 8;
    f.screen.render(42);
    assert.deepEqual(f.sizes, [[42, 1], [24, 1], [42, 3]]);
  } finally { f.screen.dispose(); }
});

test("the last output page uses the whole body and ignores a trailing newline", () => {
  const f = fixture(() => 5);
  try {
    f.screen.event({ type: "output", text: "first\nsecond\nthird\nfourth\n" });
    const full = f.screen.render(80);
    assert.deepEqual(full.slice(1, 4), ["second", "third", "fourth"]);
    f.screen.handleInput("\x1b[5~");
    assert.equal(f.screen.render(80)[1], "first");
    f.screen.handleInput("\x1b[6~");
    assert.deepEqual(f.screen.render(80).slice(1, 4), ["second", "third", "fourth"]);
    const compact = fixture(() => 3);
    try {
      compact.screen.event({ type: "output", text: "still visible\n" });
      assert.equal(compact.screen.render(80)[1], "still visible");
    } finally { compact.screen.dispose(); }
  } finally { f.screen.dispose(); }
});

test("keyboard mappings preserve SSH control keys and CR-free output", () => {
  const f = fixture();
  try {
    f.screen.handleInput("\x1b[A"); f.screen.handleInput("\x1b[3~");
    assert.deepEqual(f.input, ["\x1b[A", "\x1b[3~"]);
    f.screen.event({ type: "output", text: "synthetic\r\n" });
    assert(!f.screen.render(80).join("\n").includes("synthetic?"));
  } finally { f.screen.dispose(); }
});
