// Runs `tsc --watch` on a small project and cycles three edits, each of which
// should trigger a recompile: main.ts imports sub/x.ts (tsc starts watching
// sub/); a file is written into sub/ and main.ts drops the import (tsc closes
// its watch on sub/); main.ts is edited again. A step counts as stalled when no
// compile follows it within 20 s. With `mapper`, main.ts also imports a .txt file
// through a do-nothing content mapper, a child process of tsc.
// Four tsc processes run at once until the time is up.
//
// Usage: node watch-stall.mjs <seconds> <plain|mapper>
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [seconds, mode] = process.argv.slice(2);
const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", import.meta.url));
const end = Date.now() + Number(seconds) * 1000;

const MAPPER = `
let buffer = Buffer.alloc(0);
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const at = buffer.indexOf("\\r\\n\\r\\n");
    if (at === -1) return;
    const length = Number(/Content-Length:\\s*(\\d+)/i.exec(buffer.subarray(0, at).toString())[1]);
    if (buffer.length < at + 4 + length) return;
    const message = JSON.parse(buffer.subarray(at + 4, at + 4 + length).toString());
    buffer = buffer.subarray(at + 4 + length);
    if (message.id === undefined) continue;
    const p = message.params ?? {};
    const result = message.method === "initialize" ? { protocolVersion: p.protocolVersion ?? 1, positionEncoding: "utf-8", diagnosticSource: "fake" }
      : message.method === "openProject" ? { watchedFiles: [], optionDiagnostics: [] }
      : message.method === "transform" ? { extension: ".ts", text: "declare const value: string;\\nexport default value;\\n", mappings: [] }
      : {};
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    process.stdout.write("Content-Length: " + body.length + "\\r\\n\\r\\n");
    process.stdout.write(body);
  }
});
`;

function project() {
  // tsc also watches the project's parent, so give it a private one.
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), "watch-stall-"))), "p");
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(root, "sub", "x.ts"), "export const x = 1;\n");
  writeFileSync(join(root, "package.json"), `{ "type": "module" }`);
  const compilerOptions = { target: "esnext", module: "nodenext", strict: true, noEmit: true, types: [] };
  const tsconfig = { compilerOptions, include: ["main.ts"] };
  if (mode === "mapper") {
    mkdirSync(join(root, "node_modules", "fake-mapper"), { recursive: true });
    writeFileSync(join(root, "node_modules", "fake-mapper", "package.json"), JSON.stringify({ name: "fake-mapper", version: "1.0.0", typescript: { contentMapper: { exec: ["node", "mapper.js"], extensions: [".txt"] } } }));
    writeFileSync(join(root, "node_modules", "fake-mapper", "mapper.js"), MAPPER);
    writeFileSync(join(root, "a.txt"), "hello\n");
    tsconfig.contentMappers = [{ package: "fake-mapper" }];
  }
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify(tsconfig));
  return root;
}

const main = (n, sub) => (mode === "mapper" ? `import a from "./a.txt";\nexport const c = a;\n` : "") + (sub ? `import { x } from "./sub/x.js";\nexport const b = x;\n` : "") + `// ${n}\n`;

// One tsc --watch process; returns how many cycles it completed and whether it stalled.
function session(root) {
  return new Promise((resolve) => {
    writeFileSync(join(root, "main.ts"), main(0, false));
    const server = spawn(process.execPath, [tsc, "--watch", "--preserveWatchOutput", "--runExternalCode"], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TS_WATCH_DEBUG: "1" } });
    let compiles = 0;
    let log = "";
    let waiter = null;
    server.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      log = (log + text).slice(-4000);
      compiles += text.split("Watching for file changes").length - 1;
      if (waiter && compiles >= waiter.target) { waiter.done(true); waiter = null; }
    });
    server.stderr.on("data", (chunk) => { log = (log + chunk).slice(-4000); });
    const compiled = (target, ms = 20_000) => new Promise((done) => {
      if (compiles >= target) return done(true);
      const timer = setTimeout(() => { waiter = null; done(false); }, ms);
      waiter = { target, done: (ok) => { clearTimeout(timer); done(ok); } };
    });
    (async () => {
      let cycles = 0, stalled = null;
      if (!(await compiled(1, 60_000))) stalled = "first compile";
      while (!stalled && Date.now() < end && cycles < 50) {
        const steps = [
          ["import sub/x.ts", () => writeFileSync(join(root, "main.ts"), main(cycles, true))],
          ["write into sub/, drop the import", () => { writeFileSync(join(root, "sub", "y.txt"), String(Date.now())); writeFileSync(join(root, "main.ts"), main(cycles, false)); }],
          ["edit main.ts", () => writeFileSync(join(root, "main.ts"), main(cycles + 1, false))],
        ];
        for (const [name, act] of steps) {
          const target = compiles + 1;
          await new Promise((r) => setTimeout(r, 100));
          act();
          if (!(await compiled(target))) {
            stalled = name;
            // Keep waiting, to tell a stall that ends from one that doesn't.
            const since = Date.now();
            stalled += (await compiled(target, 280_000)) ? `; a compile came ${Math.round((Date.now() - since) / 1000) + 20} s after the step` : "; still no compile 300 s after the step";
            break;
          }
        }
        if (!stalled) cycles++;
      }
      server.kill();
      server.once("close", () => resolve({ cycles, stalled, log }));
      if (server.exitCode !== null) resolve({ cycles, stalled, log });
    })();
  });
}

let sessions = 0, cycles = 0, stalls = 0;
async function worker() {
  while (Date.now() < end) {
    const root = project();
    const result = await session(root);
    sessions++;
    cycles += result.cycles;
    if (result.stalled) {
      stalls++;
      console.log(`tsc ${sessions}: no compile within 20 s after ${result.stalled} (cycle ${result.cycles + 1}). Last output:\n${result.log.split("\n").slice(-12).join("\n")}\n`);
    }
    try { rmSync(join(root, ".."), { recursive: true, force: true }); } catch {}
  }
}
await Promise.all([worker(), worker(), worker(), worker()]);
console.log(`${mode}: ${stalls} stalls in ${cycles} completed cycles across ${sessions} tsc --watch processes`);
