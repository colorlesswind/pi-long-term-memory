import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TempProject {
  root: string;
  bundleDir: string;
  write(relativePath: string, content: string): Promise<string>;
  read(relativePath: string): Promise<string>;
  cleanup(): Promise<void>;
}

export async function createTempProject(
  files: Record<string, string> = {}
): Promise<TempProject> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-memory-test-"));
  const write = async (relativePath: string, content: string): Promise<string> => {
    const absolute = path.join(root, relativePath);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, content, "utf8");
    return absolute;
  };
  for (const [relativePath, content] of Object.entries(files)) {
    await write(relativePath, content);
  }
  return {
    root,
    bundleDir: path.join(root, ".pi", "memory"),
    write,
    read: (relativePath) => fs.readFile(path.join(root, relativePath), "utf8"),
    cleanup: () => fs.rm(root, { recursive: true, force: true })
  };
}

export const sessionTestFixture: Record<string, string> = {
  "tests/session/session.test.ts": "// session test file v1\nexport {};\n",
  "tests/测试说明.md": "# 会话测试说明\n\n- 入口: tests/session/session.test.ts\n",
  "src/app.ts": "export const app = true;\n"
};
