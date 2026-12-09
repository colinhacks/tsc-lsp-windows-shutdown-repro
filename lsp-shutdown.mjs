// A minimal LSP client for `tsc --lsp --stdio`. Each session makes a fresh project
// (tsconfig.json + main.ts), initializes with no client capabilities, opens main.ts,
// asks for a hover, optionally writes three files into the project, then sends
// `shutdown` and waits 20 s for the reply. Four sessions run at a time until the
// time is up.
//
// Usage: node lsp-shutdown.mjs <seconds> <writes|no-writes>
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [seconds, mode] = process.argv.slice(2);
const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", import.meta.url));
const end = Date.now() + Number(seconds) * 1000;
const text = `export const b = "x";\nexport const c = b;\n`;

function project() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lsp-shutdown-")));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ["main.ts"] }));
  writeFileSync(join(root, "main.ts"), text);
  return root;
}

function session(root, waitLonger) {
  return new Promise((resolve) => {
    const server = spawn(process.execPath, [tsc, "--lsp", "--stdio"], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let exitedEarly = null;
    server.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    server.stdin.on("error", () => {});
    const closed = new Promise((r) => server.once("close", (code) => r(code)));
    let buffer = Buffer.alloc(0);
    let nextId = 0;
    const pending = new Map();
    const send = (msg) => {
      const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      server.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      server.stdin.write(body);
    };
    server.stdout.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const header = buffer.indexOf("\r\n\r\n");
        if (header === -1) return;
        const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, header).toString())[1]);
        if (buffer.length < header + 4 + length) return;
        const msg = JSON.parse(buffer.subarray(header + 4, header + 4 + length).toString());
        buffer = buffer.subarray(header + 4 + length);
        if (msg.method && msg.id !== undefined) send({ id: msg.id, result: null });
        else if (msg.id !== undefined && pending.has(msg.id)) pending.get(msg.id)(msg);
      }
    });
    const request = (method, params, ms) => new Promise((done) => {
      const id = ++nextId;
      const timer = setTimeout(() => done("timeout"), ms);
      pending.set(id, (msg) => { clearTimeout(timer); done(msg); });
      send({ id, method, params });
    });
    (async () => {
      const uri = pathToFileURL(join(root, "main.ts")).href;
      await request("initialize", { processId: process.pid, rootUri: pathToFileURL(root).href, capabilities: {} }, 60_000);
      send({ method: "initialized", params: {} });
      send({ method: "textDocument/didOpen", params: { textDocument: { uri, languageId: "typescript", version: 1, text } } });
      await request("textDocument/hover", { textDocument: { uri }, position: { line: 1, character: 14 } }, 60_000);
      if (mode === "writes") {
        for (let i = 0; i < 3; i++) writeFileSync(join(root, `written-${i}.txt`), String(Date.now()));
        await new Promise((r) => setTimeout(r, Math.random() * 300));
      }
      if (server.exitCode !== null) exitedEarly = { code: server.exitCode, stderr };
      const sent = Date.now();
      const reply = request("shutdown", undefined, waitLonger ? 300_000 : 20_000);
      const hung = await Promise.race([reply, new Promise((r) => setTimeout(() => r("timeout"), 20_000))]) === "timeout";
      let lateMs;
      if (hung && waitLonger) lateMs = (await reply) === "timeout" ? null : Date.now() - sent;
      send({ method: "exit" });
      server.stdin.end();
      const kill = setTimeout(() => server.kill(), 10_000);
      await closed;
      clearTimeout(kill);
      resolve({ hung, lateMs, exitedEarly });
    })();
  });
}

let sessions = 0, hangs = 0, crashes = 0;
async function worker() {
  while (Date.now() < end) {
    const root = project();
    const { hung, lateMs, exitedEarly } = await session(root, hangs < 3);
    sessions++;
    try { rmSync(root, { recursive: true, force: true }); } catch {}
    if (exitedEarly) { crashes++; console.log(`session ${sessions}: the server exited with code ${exitedEarly.code} before shutdown:\n${exitedEarly.stderr}`); continue; }
    if (hung) {
      hangs++;
      const late = lateMs === undefined ? "" : lateMs === null ? "; still no reply after 300 s" : `; the reply came after ${lateMs} ms`;
      console.log(`session ${sessions}: no reply to shutdown within 20 s${late}`);
    }
  }
}
await Promise.all([worker(), worker(), worker(), worker()]);
console.log(`${mode}: ${hangs} of ${sessions} sessions got no reply to shutdown within 20 s${crashes ? `; ${crashes} servers exited before shutdown` : ""}`);
