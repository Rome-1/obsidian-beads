import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSrcImports } from "./src-imports.mts";

resolveSrcImports();
const { findWorkspaces, newProjects } = await import("../src/discover.ts");

const base = mkdtempSync(join(tmpdir(), "obp-discover-"));
after(() => rmSync(base, { recursive: true, force: true }));

/** Make `dir/.beads/` holding `file` (none: an empty `.beads/`). */
function beads(dir: string, file?: string): void {
	mkdirSync(join(base, dir, ".beads"), { recursive: true });
	if (file) writeFileSync(join(base, dir, ".beads", file), "");
}

beads("outer", "metadata.json"); // the vault sits inside this project
beads("outer/vault", "config.yaml");
beads("outer/vault/a", "metadata.json");
beads("outer/vault/b/c", "redirect");
beads("outer/vault/b/c/d", "metadata.json"); // three levels down
beads("outer/vault/.hidden", "metadata.json");
beads("outer/vault/node_modules/pkg", "metadata.json");
beads("outer/vault/notbd"); // like bd's own ~/.beads: no workspace files
mkdirSync(join(base, "outer/vault/notbd/.beads/eventsData"));
symlinkSync(join(base, "outer/vault/a"), join(base, "outer/vault/linked"));

const vault = join(base, "outer/vault");
const inBase = (dirs: string[]) => dirs.filter((d) => d.startsWith(base)).map((d) => d.slice(base.length + 1));

test("finds the vault, the folders above it, then two levels inside, nearest first", async () => {
	assert.deepEqual(inBase(await findWorkspaces(vault)), ["outer/vault", "outer", "outer/vault/a", "outer/vault/b/c"]);
});

test("depth reaches further down; dot-folders, node_modules and symlinks stay skipped", async () => {
	assert.deepEqual(inBase(await findWorkspaces(vault, { depth: 3 })), [
		"outer/vault",
		"outer",
		"outer/vault/a",
		"outer/vault/b/c",
		"outer/vault/b/c/d",
	]);
});

test("maxDirs stops the scan inside the vault, not the walk up", async () => {
	assert.deepEqual(inBase(await findWorkspaces(vault, { maxDirs: 1 })), ["outer/vault", "outer", "outer/vault/a"]);
});

test("a vault folder that doesn't exist finds nothing inside it", async () => {
	assert.deepEqual(inBase(await findWorkspaces(join(base, "missing"))), []);
});

test("newProjects skips folders already listed, by root or .beads path, and keeps names unique", () => {
	const got = newProjects(
		[
			{ name: "vault", path: join(vault, ".beads") },
			{ name: "a", path: "/elsewhere/a" },
		],
		[vault, join(base, "outer"), join(vault, "a"), join(vault, "a")],
	);
	assert.deepEqual(got, [
		{ name: "outer", path: join(base, "outer") },
		{ name: "a 2", path: join(vault, "a") },
	]);
});
