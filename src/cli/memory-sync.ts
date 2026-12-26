import { promises as fs } from "node:fs";
import { locationForRoot } from "../memory/project";
import {
  formatSyncReport,
  pendingResults,
  syncProject
} from "../memory/sync/sync-service";
import { reconcileEntries } from "../memory/sync/headless-pi";

interface CliOptions {
  root: string;
  project?: string;
  ids: string[];
  fix: boolean;
  json: boolean;
  help: boolean;
  provider?: string;
  model?: string;
  timeoutMs?: number;
}

const USAGE = `Usage: npm run memory:sync -- [options]

Checks every memory in the project's OKF bundle (.pi/memory) against the source
files recorded in its frontmatter. Entries whose sources changed or vanished are
marked needs_review and written to log.md. By default it only detects, marks
and reports; it never rewrites memory content.

Options:
  --root <dir>        Project root (default: current working directory)
  --project <id>      Override the project id (default: slug of the root folder name)
  --id <conceptId>    Restrict --fix to specific concepts (repeatable or comma-separated)
  --fix               After detection, call headless pi (pi -p --mode json) to
                      rewrite needs_review memories. Run only after human review.
  --provider <name>   Provider passed to headless pi (--fix only)
  --model <pattern>   Model passed to headless pi (--fix only)
  --timeout <ms>      Timeout per headless pi run (default: 180000)
  --json              Print machine-readable JSON instead of text
  --help              Show this help

Exit codes:
  0  everything fresh / reconciliation succeeded
  2  pending changes or needs_review entries require attention
  1  unexpected error`;

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    root: process.cwd(),
    ids: [],
    fix: false,
    json: false,
    help: false
  };
  const takeValue = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${flag}`);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--root":
        options.root = takeValue(i, arg);
        i++;
        break;
      case "--project":
        options.project = takeValue(i, arg);
        i++;
        break;
      case "--id":
        options.ids.push(
          ...takeValue(i, arg)
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean)
        );
        i++;
        break;
      case "--fix":
        options.fix = true;
        break;
      case "--provider":
        options.provider = takeValue(i, arg);
        i++;
        break;
      case "--model":
        options.model = takeValue(i, arg);
        i++;
        break;
      case "--timeout": {
        const raw = takeValue(i, arg);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`Invalid --timeout value: ${raw}`);
        }
        options.timeoutMs = parsed;
        i++;
        break;
      }
      case "--json":
        options.json = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const location = locationForRoot(options.root, options.project);
  if (!(await pathExists(location.bundleDir))) {
    const message = `No memory bundle found at ${location.bundleDir} (project "${location.projectId}"). Nothing to sync.`;
    if (options.json) {
      console.log(JSON.stringify({ projectId: location.projectId, bundleDir: location.bundleDir, found: false }, null, 2));
    } else {
      console.log(message);
    }
    return 0;
  }

  const report = await syncProject(location);
  const pending = pendingResults(report);

  if (!options.fix) {
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatSyncReport(report));
    }
    return pending.length === 0 && report.invalid.length === 0 ? 0 : 2;
  }

  if (!options.json) {
    console.log(formatSyncReport(report));
    console.log("");
  }

  const targets = options.ids.length > 0
    ? pending.filter((result) => options.ids.includes(result.id))
    : pending;

  if (options.ids.length > 0) {
    const pendingIds = new Set(pending.map((result) => result.id));
    const notPending = options.ids.filter((id) => !pendingIds.has(id));
    if (notPending.length > 0 && !options.json) {
      console.log(`Ignoring ids that are not pending: ${notPending.join(", ")}`);
    }
  }

  if (targets.length === 0) {
    if (options.json) {
      console.log(JSON.stringify({ projectId: location.projectId, reconciled: [], message: "Nothing pending to reconcile" }, null, 2));
    } else {
      console.log("Nothing pending to reconcile.");
    }
    return 0;
  }

  const results = await reconcileEntries(
    location,
    report,
    targets.map((target) => target.id),
    {
      provider: options.provider,
      model: options.model,
      timeoutMs: options.timeoutMs
    }
  );

  if (options.json) {
    console.log(JSON.stringify({ projectId: location.projectId, reconciled: results }, null, 2));
  } else {
    for (const result of results) {
      console.log(`[${result.ok ? "ok" : "failed"}] ${result.entryId}`);
      if (result.summary) console.log(`  ${result.summary.replace(/\s+/g, " ").trim()}`);
      if (result.error) console.log(`  error: ${result.error}`);
    }
  }

  const after = await syncProject(location, { mark: false });
  const remaining = pendingResults(after);
  if (!options.json) {
    console.log("");
    console.log(
      remaining.length === 0
        ? "All memories are current after reconciliation."
        : `Still pending: ${remaining.map((result) => result.id).join(", ")}`
    );
  }
  return results.every((result) => result.ok) && remaining.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
