export type MemoryOrigin = "user_confirmed" | "agent_inferred";
export type MemoryStatus = "current" | "needs_review";
export type Freshness = "fresh" | "stale" | "missing" | "untracked";

export interface SourceRef {
  /** POSIX-style path relative to the project root. */
  path: string;
  sha256: string;
  size: number;
  mtimeMs: number;
}

export interface MemoryEntry {
  /** Concept id; also the file path inside the OKF bundle (`<id>.md`). */
  id: string;
  /** Mandatory OKF frontmatter field. */
  type: string;
  title: string;
  description?: string;
  /** OKF `resource` field: primary source file or URL. */
  resource?: string;
  tags: string[];
  /** ISO timestamp of the last content change. */
  timestamp: string;
  project: string;
  /** Human-readable provenance, e.g. "用户会话确认 + 阅读 tests/...". */
  source: string;
  origin: MemoryOrigin;
  status: MemoryStatus;
  verifiedAt?: string;
  sources: SourceRef[];
  /** Unknown frontmatter keys, preserved verbatim for OKF interoperability. */
  extra: Record<string, unknown>;
  /** Markdown body. */
  content: string;
  /** Absolute path of the concept file (transient, computed on read). */
  path?: string;
  /** Freshness of tracked sources (transient, computed on read). */
  freshness?: Freshness;
  /** Source paths that changed or vanished (transient, computed on read). */
  changedSources?: string[];
}

export interface NewMemoryInput {
  id?: string;
  type: string;
  title: string;
  description?: string;
  resource?: string;
  tags?: string[];
  source: string;
  origin?: MemoryOrigin;
  sources?: string[];
  content: string;
}

export interface MemoryPatch {
  type?: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  source?: string;
  origin?: MemoryOrigin;
  status?: MemoryStatus;
  sources?: string[];
  content?: string;
}

export interface MemoryQuery {
  id?: string;
  query?: string;
  tags?: string[];
  type?: string;
}

export type MemoryErrorCode =
  | "invalid"
  | "not_found"
  | "conflict"
  | "unknown_project"
  | "io";

export class MemoryError extends Error {
  constructor(
    message: string,
    readonly code: MemoryErrorCode
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

/**
 * Backend-agnostic memory storage contract. All methods are async so that
 * Markdown, SQL and vector backends (or a hybrid composing them) can
 * implement the same interface.
 */
export interface MemoryStore {
  write(projectId: string, input: NewMemoryInput): Promise<MemoryEntry>;
  find(projectId: string, query?: MemoryQuery): Promise<MemoryEntry[]>;
  read(projectId: string, id: string): Promise<MemoryEntry | null>;
  update(projectId: string, id: string, patch: MemoryPatch): Promise<MemoryEntry>;
  delete(projectId: string, id: string): Promise<boolean>;
}
