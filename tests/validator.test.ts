import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import { validateBundle, validateConcept } from "../src/memory/okf/validator";
import { createTempProject } from "./helpers";
import type { TempProject } from "./helpers";

describe("OKF validator", () => {
  let project: TempProject;

  beforeEach(async () => {
    project = await createTempProject();
    await fs.mkdir(project.bundleDir, { recursive: true });
  });

  afterEach(async () => {
    await project.cleanup();
  });

  it("accepts valid concepts with arbitrary types and extra keys", async () => {
    await fs.writeFile(
      path.join(project.bundleDir, "note.md"),
      "---\ntype: AnythingGoes\nextra: 1\n---\n\nbody\n",
      "utf8"
    );
    expect(await validateBundle(project.bundleDir)).toEqual({ ok: true, issues: [] });
  });

  it("requires a non-empty string type", async () => {
    const file = path.join(project.bundleDir, "bad.md");
    await fs.writeFile(file, "---\ntitle: missing type\n---\n\nbody\n", "utf8");
    expect(await validateConcept(file)).toEqual([
      { file: "bad.md", message: 'OKF requires a non-empty string "type" field' }
    ]);

    await fs.writeFile(file, "---\ntype: \"  \"\n---\n\nbody\n", "utf8");
    expect(await validateConcept(file)).toHaveLength(1);
  });

  it("reports unparseable frontmatter", async () => {
    const file = path.join(project.bundleDir, "broken.md");
    await fs.writeFile(file, "no frontmatter at all\n", "utf8");
    const issues = await validateConcept(file);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/Missing YAML frontmatter/);
  });

  it("validates index.md structure", async () => {
    await fs.writeFile(
      path.join(project.bundleDir, "index.md"),
      "- [x](x.md)\n",
      "utf8"
    );
    const result = await validateBundle(project.bundleDir);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /level-1 Markdown heading/.test(issue.message))).toBe(true);

    await fs.writeFile(
      path.join(project.bundleDir, "index.md"),
      "# Index\n\n- not a link\n",
      "utf8"
    );
    const result2 = await validateBundle(project.bundleDir);
    expect(result2.issues.some((issue) => /must link to a concept file/.test(issue.message))).toBe(true);
  });

  it("validates log.md structure", async () => {
    await fs.writeFile(
      path.join(project.bundleDir, "log.md"),
      "# Log\n\n## not a timestamp\n- x\n",
      "utf8"
    );
    const result = await validateBundle(project.bundleDir);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /ISO timestamp/.test(issue.message))).toBe(true);

    await fs.writeFile(
      path.join(project.bundleDir, "log.md"),
      "# Log\n\n## 2026-12-26T03:00:00.000Z — write — x\n- ok\n",
      "utf8"
    );
    expect((await validateBundle(project.bundleDir)).ok).toBe(true);
  });

  it("tolerates broken links", async () => {
    await fs.writeFile(
      path.join(project.bundleDir, "index.md"),
      "# Index\n\n- [x](missing.md)\n",
      "utf8"
    );
    expect((await validateBundle(project.bundleDir)).ok).toBe(true);
  });

  it("fails when the bundle directory does not exist", async () => {
    const result = await validateBundle(path.join(project.root, "nope"));
    expect(result.ok).toBe(false);
  });
});
