import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundle } from "./bundle.js";

export interface DeployOptions {
  /** The Lambda entry. It must export `handler`. */
  api?: string;
  /** The directory to sync to the bucket. */
  static?: string;
  /** The code of the site's viewer-request CloudFront Function. */
  viewerRequest?: string;
}

/** How often, and how long, deploy polls the function update. */
export interface Timing {
  pollMs: number;
  timeoutMs: number;
}

const TIMING: Timing = { pollMs: 2_000, timeoutMs: 5 * 60_000 };

/**
 * Runs the given steps in order, then invalidates the distribution. The order
 * is deliberate; see "Deploy" in the repo README. The `aws` CLI runs with
 * `env`.
 */
export async function deploy(
  options: DeployOptions,
  env: NodeJS.ProcessEnv = process.env,
  timing: Timing = TIMING,
): Promise<void> {
  const aws = (args: string[], capture = false) => run(args, env, capture);
  if (!options.api && !options.static && !options.viewerRequest) {
    throw new Error("give at least one of --api <entry>, --static <dir> and --viewer-request <file.js>");
  }
  const functionName = options.api ? required(env, "SITE_FUNCTION_NAME", "--api") : undefined;
  const bucket = options.static ? required(env, "SITE_BUCKET", "--static") : undefined;
  const viewerRequestFunction = options.viewerRequest
    ? required(env, "SITE_VIEWER_REQUEST_FUNCTION", "--viewer-request")
    : undefined;
  const distributionId = required(env, "SITE_DISTRIBUTION_ID");
  // The sync deletes what the directory does not hold, so an empty one would
  // delete the live site.
  if (options.static && !(await hasFiles(options.static))) {
    throw new Error(`--static ${options.static} is missing or empty`);
  }
  if (options.viewerRequest && !(await isNonEmptyFile(options.viewerRequest))) {
    throw new Error(`--viewer-request ${options.viewerRequest} is missing or empty`);
  }

  if (options.api && functionName) {
    log(`bundling ${options.api}`);
    const { zip } = await bundle(options.api);
    const dir = await mkdtemp(join(tmpdir(), "elastane-"));
    try {
      const file = join(dir, "function.zip");
      await writeFile(file, zip);
      log(`updating function ${functionName} (${zip.length} bytes)`);
      await aws(["lambda", "update-function-code", "--function-name", functionName, "--zip-file", `fileb://${file}`, "--output", "json"], true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    await waitForUpdate(aws, functionName, timing);
  }

  if (options.static && bucket) {
    log(`syncing ${options.static} to s3://${bucket}`);
    await aws(["s3", "sync", options.static, `s3://${bucket}`, "--delete"]);
  }

  if (options.viewerRequest && viewerRequestFunction) {
    log(`publishing viewer-request function ${viewerRequestFunction}`);
    await publishViewerRequest(aws, viewerRequestFunction, options.viewerRequest);
  }

  log(`invalidating distribution ${distributionId}`);
  await aws(["cloudfront", "create-invalidation", "--distribution-id", distributionId, "--paths", "/*", "--output", "json"], true);
  log("deployed");
}

// Not `aws lambda wait function-updated`: that waiter calls
// GetFunctionConfiguration, which the publish role does not have.
async function waitForUpdate(
  aws: (args: string[], capture: boolean) => Promise<string>,
  functionName: string,
  { pollMs, timeoutMs }: Timing,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const out = await aws(["lambda", "get-function", "--function-name", functionName, "--output", "json"], true);
    const config = (parseJson(out, "get-function") as { Configuration?: { LastUpdateStatus?: string; LastUpdateStatusReason?: string } }).Configuration ?? {};
    if (config.LastUpdateStatus === "Successful") return;
    if (config.LastUpdateStatus === "Failed") {
      throw new Error(`the function update failed: ${config.LastUpdateStatusReason ?? "no reason given"}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `the function update did not finish in ${timeoutMs / 1000} seconds: LastUpdateStatus is ${config.LastUpdateStatus ?? "missing"}`,
      );
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

// UpdateFunction replaces the whole config, so it gets back the described one.
// A published function is live; there is no status to wait for.
async function publishViewerRequest(
  aws: (args: string[], capture: boolean) => Promise<string>,
  name: string,
  file: string,
): Promise<void> {
  const described = parseJson(
    await aws(["cloudfront", "describe-function", "--name", name, "--stage", "DEVELOPMENT", "--output", "json"], true),
    "describe-function",
  ) as { ETag?: string; FunctionSummary?: { FunctionConfig?: unknown } };
  const config = described.FunctionSummary?.FunctionConfig;
  if (!described.ETag || !config) throw new Error(`describe-function gave no ETag or FunctionConfig for ${name}`);

  const update = ["cloudfront", "update-function", "--name", name, "--if-match", described.ETag];
  update.push("--function-config", JSON.stringify(config), "--function-code", `fileb://${file}`, "--output", "json");
  const updated = parseJson(await aws(update, true), "update-function") as { ETag?: string };
  if (!updated.ETag) throw new Error(`update-function gave no ETag for ${name}`);

  await aws(["cloudfront", "publish-function", "--name", name, "--if-match", updated.ETag, "--output", "json"], true);
}

async function isNonEmptyFile(file: string): Promise<boolean> {
  try {
    const info = await stat(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function hasFiles(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length > 0;
  } catch {
    return false;
  }
}

function parseJson(text: string, step: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`could not read the ${step} output: ${(error as Error).message}`);
  }
}

function required(env: NodeJS.ProcessEnv, name: string, flag?: string): string {
  const value = env[name];
  if (!value) throw new Error(flag ? `${flag} needs ${name}` : `deploy needs ${name}`);
  return value;
}

function run(args: string[], env: NodeJS.ProcessEnv, capture: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("aws", args, { env, stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
    let out = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.on("error", (error) => reject(new Error(`could not run aws: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`aws ${args.slice(0, 2).join(" ")} exited with ${code}`));
    });
  });
}

function log(message: string): void {
  console.error(`elastane: ${message}`);
}
