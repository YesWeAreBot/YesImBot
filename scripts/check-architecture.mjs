import fs from "node:fs";
import path from "node:path";

import ts from "typescript";

const coreDir = path.resolve(process.cwd(), "packages/core/src");
function walk(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === "__tests__") continue;
            out.push(...walk(full));
        } else if (entry.name.endsWith(".ts") && !entry.name.includes(".test.")) {
            out.push(full);
        }
    }
    return out;
}

function moduleOf(filePath) {
    const rel = path.relative(coreDir, filePath).split(path.sep);
    return rel.length > 1 ? rel[0] : "root";
}

const edges = new Map();
const runtimeEdges = new Map();
const files = walk(coreDir);
const violations = [];
const options = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
function scan(file, content, runtime) {
    const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest);
    for (const node of source.statements) {
        if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
        const spec = node.moduleSpecifier?.text;
        if (!spec?.startsWith(".")) continue;
        const dest = ts.resolveModuleName(spec, file, options, ts.sys).resolvedModule?.resolvedFileName;
        if (!dest) {
            if (!runtime) violations.push("Unresolved import " + file + " => " + spec);
            continue;
        }
        if (path.relative(coreDir, dest).startsWith("..")) continue;
        if (runtime) runtimeEdges.get(file).push(dest);
        const a = moduleOf(file),
            b = moduleOf(dest);
        if (a === b) continue;
        const key = a + "->" + b;
        if (!edges.has(key)) edges.set(key, []);
        if (!runtime) edges.get(key).push(path.relative(coreDir, file) + " => " + spec);
    }
}
for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    runtimeEdges.set(file, []);
    scan(file, content, false);
    if (!file.endsWith(".d.ts")) scan(file, ts.transpileModule(content, { compilerOptions: options, fileName: file }).outputText, true);
}
const done = new Set(),
    stack = [];
function visit(file) {
    if (stack.includes(file)) {
        violations.push("Runtime import cycle: " + [...stack.slice(stack.indexOf(file)), file].map((f) => path.relative(coreDir, f)).join(" -> "));
        return;
    }
    if (done.has(file)) return;
    done.add(file);
    stack.push(file);
    for (const next of runtimeEdges.get(file) ?? []) visit(next);
    stack.pop();
}
for (const file of files) visit(file);
// 2. shared must have 0 outgoing edges; contracts may only depend on shared
for (const [key, list] of edges.entries()) {
    const [src, dst] = key.split("->");
    if (src === "model" && dst === "commands") violations.push(`Model code must not depend on commands: ${list[0]}`);
    if (src === "shared") {
        violations.push(`Layer violation: shared must have 0 outgoing imports, found ${key} (${list[0]})`);
    }
    if (src === "contracts" && dst !== "shared") {
        violations.push(`Layer violation: contracts may only import shared, found ${key} (${list[0]})`);
    }
}

if (violations.length) {
    console.error("Architecture boundary check failed:\n" + violations.join("\n\n"));
    process.exit(1);
}
console.log(`Architecture boundary check passed (0 static runtime file cycles, ${edges.size} module edges including types).`);
