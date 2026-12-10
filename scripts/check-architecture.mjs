import fs from "node:fs";
import path from "node:path";

const coreDir = path.resolve(process.cwd(), "packages/core/src");
const importRe = /(?:import|export)\s+(?:type\s+)?(?:[^'"]+\s+from\s+)?['"]([^'"]+)['"]/g;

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
for (const file of walk(coreDir)) {
    const srcMod = moduleOf(file);
    const content = fs.readFileSync(file, "utf8");
    for (const match of content.matchAll(importRe)) {
        const spec = match[1];
        if (!spec.startsWith(".")) continue;
        const resolved = path.resolve(path.dirname(file), spec);
        const rel = path.relative(coreDir, resolved);
        if (rel.startsWith("..")) continue;
        const dstMod = rel.split(path.sep).length > 1 ? rel.split(path.sep)[0] : "root";
        if (dstMod === srcMod) continue;
        const key = `${srcMod}->${dstMod}`;
        if (!edges.has(key)) edges.set(key, []);
        edges.get(key).push(`${path.relative(coreDir, file)} => ${spec}`);
    }
}

const violations = [];

// 1. No bidirectional module-level cycles
const seen = new Set();
for (const key of edges.keys()) {
    const [a, b] = key.split("->");
    const rev = `${b}->${a}`;
    if (edges.has(rev) && !seen.has(rev)) {
        seen.add(key);
        violations.push(`Bidirectional module cycle: ${a} <-> ${b}\n  ${a}->${b}: ${edges.get(key)[0]}\n  ${b}->${a}: ${edges.get(rev)[0]}`);
    }
}

// 2. shared must have 0 outgoing edges; contracts may only depend on shared
for (const [key, list] of edges.entries()) {
    const [src, dst] = key.split("->");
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
console.log(`Architecture boundary check passed (0 module cycles across ${edges.size} directed module edges).`);
