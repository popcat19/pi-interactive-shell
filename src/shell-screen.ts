// Purpose: Display bounded PTY output and forward local input while a task runs.
import { decodeKittyPrintable, isKeyRelease, matchesKey, wrapTextWithAnsi, truncateToWidth, visibleWidth, type KeyId } from "@earendil-works/pi-tui";
import { boundedShellTail, sanitizeShellText } from "./shell-text.ts";

export type ScreenActions = {
  input(data: string): void;
  cancel(): void;
  close(): void;
  detach(): void;
  resize(columns: number, rows: number): void;
};

export class ShellScreen {
  private disposed = false;
  private finished = false;
  private output = "";
  private identity = "Shell";
  private command = "";
  private prompt = "";
  private outputPage = 0;
  private outputPages = 1;
  private followOutput = true;
  private dimensions = "";
  private actions: ScreenActions;
  private redraw: () => void;
  private currentHeight: () => number;
  private style: (role: "accent" | "warning", text: string) => string;
  constructor(actions: ScreenActions, redraw: () => void, currentHeight = () => 24, style: (role: "accent" | "warning", text: string) => string = (_role, text) => text) {
    this.actions = actions; this.redraw = redraw; this.currentHeight = currentHeight; this.style = style;
  }
  start(id: string, command = "") {
    this.identity = `Task ${id}`;
    this.command = command.replace(/[\x00-\x1f\x7f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
  invalidate() {}
  event(event: { type: string; text?: string; id?: number }) {
    if (this.disposed || this.finished) return false;
    if (event.type === "output") {
      this.output = boundedShellTail(this.output + sanitizeShellText(event.text ?? ""), 16384);
      this.prompt = "";
    } else if (event.type === "prompt") {
      this.prompt = boundedShellTail(sanitizeShellText(event.text ?? "Input requested", false), 256);
    } else if (event.type === "invalidate" || event.type === "submitted") this.prompt = "";
    this.redraw();
    return event.type === "prompt";
  }
  finish(_status: string) {
    if (this.disposed || this.finished) return;
    this.finished = true;
    this.actions.close();
  }
  handleInput(data: string) {
    if (this.disposed || this.finished || isKeyRelease(data)) return;
    if (matchesKey(data, "escape")) { this.actions.cancel(); return; }
    if (matchesKey(data, "ctrl+]")) { this.actions.detach(); return; }
    if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
      this.outputPage = Math.max(0, Math.min(this.outputPages - 1, this.outputPage + (matchesKey(data, "pageUp") ? -1 : 1)));
      this.followOutput = this.outputPage === this.outputPages - 1;
      this.redraw();
      return;
    }
    // Pi can deliver Kitty key encodings even though the child uses a plain PTY.
    const keys: [KeyId, string][] = [["enter", "\r"], ["backspace", "\x7f"], ["tab", "\t"], ["up", "\x1b[A"], ["down", "\x1b[B"], ["right", "\x1b[C"], ["left", "\x1b[D"], ["home", "\x1b[H"], ["end", "\x1b[F"], ["delete", "\x1b[3~"]];
    for (let i = 1; i <= 26; i++) keys.push([`ctrl+${String.fromCharCode(96 + i)}` as KeyId, String.fromCharCode(i)]);
    const key = keys.find(([name]) => matchesKey(data, name));
    const value = key?.[1] ?? decodeKittyPrintable(data) ?? data.replace(/^\x1b\[200~/, "").replace(/\x1b\[201~$/, "");
    this.actions.input(value);
  }
  render(width: number): string[] {
    const w = Math.max(1, width), limit = Math.max(1, this.currentHeight());
    const wrap = (text: string) => wrapTextWithAnsi(text, w);
    const clip = (text: string) => truncateToWidth(text, w, "…");
    const showContext = limit >= 2;
    const showHints = limit >= 3;
    const showIdentity = limit >= 6;
    const commandRows = Math.max(0, Math.min(2, limit - 3 - Number(showIdentity)));
    const command = this.command && commandRows ? wrap(`${w >= 30 ? "Running command: " : "$ "}${this.command}`) : [];
    const header = command.slice(0, commandRows);
    if (command.length > header.length) header[header.length - 1] = `${truncateToWidth(header.at(-1)!, w - 1, "")}…`;
    if (showIdentity) header.push(this.identity);
    const pageSize = limit - header.length - Number(showContext) - Number(showHints);
    const dimensions = `${w}:${pageSize}`;
    if (dimensions !== this.dimensions) {
      this.dimensions = dimensions;
      this.actions.resize(w, pageSize);
    }
    const fullPrompt = `Input requested by command: ${this.prompt}`;
    const promptLine = visibleWidth(fullPrompt) <= w ? fullPrompt : `${w >= 12 ? "Input: " : ""}${this.prompt}`;
    const request = this.prompt ? this.style("warning", clip(promptLine)) : "";
    if (!showContext && request) return [request];
    const output = wrap(this.output.replace(/\n$/, "") || "(No output yet)");
    this.outputPages = Math.max(1, Math.ceil(output.length / pageSize));
    this.outputPage = this.followOutput ? this.outputPages - 1 : Math.min(this.outputPage, this.outputPages - 1);
    const pageEnd = output.length - (this.outputPages - 1 - this.outputPage) * pageSize;
    const page = `${this.outputPage + 1}/${this.outputPages}`;
    const hints = [
      `Type anytime | Esc: stop | Ctrl+]: detach | PgUp/PgDn: output ${page}`,
      `Esc: stop | Ctrl+]: detach | PgUp/Dn ${page}`,
      `Esc stop | ^] detach | ${page}`,
      "Esc stop | ^] detach",
      "Esc stop | ^]",
    ].find(line => visibleWidth(line) <= w) ?? "Esc ^]";
    return [
      ...header.map(line => this.style("accent", clip(line))),
      ...(showContext ? [request || this.style("accent", clip(showIdentity ? "Shell input active" : this.identity))] : []),
      ...output.slice(Math.max(0, pageEnd - pageSize), pageEnd).map(clip),
      ...(showHints ? [clip(hints)] : []),
    ];
  }
  dispose() { this.disposed = true; this.output = ""; this.prompt = ""; }
}
