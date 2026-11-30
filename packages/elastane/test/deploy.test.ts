import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundle } from "../src/cli/bundle.js";
import { deploy } from "../src/cli/deploy.js";
import { localDynamoDB } from "../src/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = join(root, "src/cli/index.ts");
const entry = join(root, "test/fixtures/site/api/src/lambda.ts");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "elastane-deploy-"));
  await mkdir(join(dir, "dist"));
  await writeFile(join(dir, "dist", "index.html"), "<!doctype html>");
  await writeFile(join(dir, "viewer-request.js"), "function handler(event) { return event.request; }");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const site = {
  SITE_FUNCTION_NAME: "fn",
  SITE_BUCKET: "bucket",
  SITE_DISTRIBUTION_ID: "EDIST",
  SITE_VIEWER_REQUEST_FUNCTION: "demo-viewer-request",
};

// Runs the CLI with the stub aws first on PATH.
function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; stderr: string; calls: string[][] }>((resolve) => {
    const log = join(dir, "aws.log");
    execFile(
      process.execPath,
      ["--import", "tsx", cli, ...args],
      {
        cwd: root,
        env: {
          PATH: `${join(root, "test/bin")}${delimiter}${process.env.PATH}`,
          AWS_STUB_LOG: log,
          AWS_STUB_ZIP: join(dir, "function.zip"),
          ...env,
        },
      },
      async (error, _stdout, stderr) => {
        const text = await readFile(log, "utf8").catch(() => "");
        const calls = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
        resolve({ code: error ? (error.code as number) : 0, stderr, calls });
      },
    );
  });
}

// Runs deploy() in this process, with the stub aws and fast polling.
async function runHere(options: { api?: string; static?: string; viewerRequest?: string }, env: Record<string, string>, timeoutMs = 5_000) {
  const log = join(dir, "aws.log");
  const error = await deploy(
    options,
    { PATH: `${join(root, "test/bin")}${delimiter}${process.env.PATH}`, AWS_STUB_LOG: log, AWS_STUB_ZIP: join(dir, "function.zip"), ...env },
    { pollMs: 10, timeoutMs },
  ).then(
    () => undefined,
    (e: Error) => e,
  );
  const text = await readFile(log, "utf8").catch(() => "");
  return { error, calls: text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) };
}

// The service and command of each call.
const steps = (calls: string[][]) => calls.map((c) => c.slice(0, 2).join(" "));

// The calls, with the temp zip path as a placeholder.
const withZip = (calls: string[][]) =>
  calls.map((c) => c.map((arg) => (arg.startsWith("fileb://") && arg.endsWith(".zip") ? "fileb://<zip>" : arg)));

const viewerRequestCalls = (file: string) => [
  ["cloudfront", "describe-function", "--name", "demo-viewer-request", "--stage", "DEVELOPMENT", "--output", "json"],
  [
    "cloudfront", "update-function", "--name", "demo-viewer-request", "--if-match", "E1",
    "--function-config", '{"Comment":"c","Runtime":"cloudfront-js-2.0"}',
    "--function-code", `fileb://${file}`, "--output", "json",
  ],
  ["cloudfront", "publish-function", "--name", "demo-viewer-request", "--if-match", "E2", "--output", "json"],
];

describe("elastane deploy", () => {
  it("updates the function, waits, syncs the bucket, publishes the viewer-request function, then invalidates", async () => {
    const viewerRequest = join(dir, "viewer-request.js");
    const { error, calls } = await runHere(
      { api: entry, static: join(dir, "dist"), viewerRequest },
      { ...site, AWS_STUB_STATUSES: "InProgress,Successful" },
    );
    expect(error).toBeUndefined();
    const getFunction = ["lambda", "get-function", "--function-name", "fn", "--output", "json"];
    expect(withZip(calls)).toEqual([
      ["lambda", "update-function-code", "--function-name", "fn", "--zip-file", "fileb://<zip>", "--output", "json"],
      getFunction,
      getFunction,
      ["s3", "sync", join(dir, "dist"), "s3://bucket", "--delete"],
      ...viewerRequestCalls(viewerRequest),
      ["cloudfront", "create-invalidation", "--distribution-id", "EDIST", "--paths", "/*", "--output", "json"],
    ]);
  });

  it("deploys only the viewer-request function with --viewer-request", async () => {
    const viewerRequest = join(dir, "viewer-request.js");
    const { code, stderr, calls } = await run(["deploy", "--viewer-request", viewerRequest], {
      SITE_VIEWER_REQUEST_FUNCTION: "demo-viewer-request",
      SITE_DISTRIBUTION_ID: "EDIST",
    });
    expect(code, stderr).toBe(0);
    expect(calls).toEqual([
      ...viewerRequestCalls(viewerRequest),
      ["cloudfront", "create-invalidation", "--distribution-id", "EDIST", "--paths", "/*", "--output", "json"],
    ]);
  });

  for (const [name, setup] of [
    ["missing", () => rm(join(dir, "viewer-request.js"))],
    ["empty", () => writeFile(join(dir, "viewer-request.js"), "")],
    ["directory as a", () => rm(join(dir, "viewer-request.js")).then(() => mkdir(join(dir, "viewer-request.js")))],
  ] as const) {
    it(`refuses a ${name} --viewer-request file before any aws call`, async () => {
      await setup();
      const { code, calls, stderr } = await run(
        ["deploy", "--static", join(dir, "dist"), "--viewer-request", join(dir, "viewer-request.js")],
        site,
      );
      expect(code).not.toBe(0);
      expect(stderr).toContain("missing or empty");
      expect(calls).toEqual([]);
    });
  }

  for (const [failing, done] of [
    ["cloudfront describe-function", ["cloudfront describe-function"]],
    ["cloudfront update-function", ["cloudfront describe-function", "cloudfront update-function"]],
    ["cloudfront publish-function", ["cloudfront describe-function", "cloudfront update-function", "cloudfront publish-function"]],
  ] as const) {
    it(`stops with no invalidation when ${failing} fails`, async () => {
      const { code, calls } = await run(["deploy", "--viewer-request", join(dir, "viewer-request.js")], {
        ...site,
        AWS_STUB_FAIL: failing,
      });
      expect(code).not.toBe(0);
      expect(steps(calls)).toEqual(done);
    });
  }

  it("bundles a Hono entry whose handler answers a function-URL event", async () => {
    const { code, stderr, calls } = await run(["deploy", "--api", entry], site);
    expect(code, stderr).toBe(0);
    expect(steps(calls)).toEqual(["lambda update-function-code", "lambda get-function", "cloudfront create-invalidation"]);

    const files = unzipSync(await readFile(join(dir, "function.zip")));
    expect(Object.keys(files)).toEqual(["index.mjs"]);
    const bundle = join(dir, "bundle", "index.mjs");
    await mkdir(join(dir, "bundle"));
    await writeFile(bundle, files["index.mjs"]!);

    // The deployed code reaches dynalite through the SDK's environment.
    const env = { ...process.env };
    await localDynamoDB({ dir: join(dir, "data") });
    try {
      const { handler } = (await import(pathToFileURL(bundle).href)) as {
        handler: (event: unknown, context: unknown) => Promise<{ statusCode: number; body: string }>;
      };
      const post = await handler(urlEvent("POST", "/api/entries", '{"name":"Ann"}'), {});
      expect(post.statusCode).toBe(201);
      const get = await handler(urlEvent("GET", "/api/entries"), {});
      expect(get.statusCode).toBe(200);
      expect(JSON.parse(get.body)).toEqual([{ name: "Ann" }]);
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
    }
  }, 60_000);

  it("leaves dynalite out of the bundle of an entry that imports elastane", async () => {
    const { zip, inputs } = await bundle(join(root, "test/fixtures/imports-elastane.ts"));
    expect(inputs.some((i) => i.includes("src/local-dynamodb/index.ts"))).toBe(true);
    expect(inputs.filter((i) => /node_modules\/(\.pnpm\/)?(dynalite|classic-level|abstract-level)/.test(i))).toEqual([]);
    const code = new TextDecoder().decode(unzipSync(zip)["index.mjs"]);
    // It loads where dynalite cannot be found, as in Lambda.
    const file = join(dir, "index.mjs");
    await writeFile(file, code);
    const { handler } = (await import(pathToFileURL(file).href)) as { handler: () => Promise<string> };
    expect(await handler()).toBe("function");
  });

  it("deploys only the bucket with --static", async () => {
    const { code, calls } = await run(["deploy", "--static", join(dir, "dist")], {
      SITE_BUCKET: "bucket",
      SITE_DISTRIBUTION_ID: "EDIST",
    });
    expect(code).toBe(0);
    expect(steps(calls)).toEqual(["s3 sync", "cloudfront create-invalidation"]);
  });

  for (const [flag, missing] of [
    ["--api", "SITE_FUNCTION_NAME"],
    ["--static", "SITE_BUCKET"],
    ["--static", "SITE_DISTRIBUTION_ID"],
    ["--viewer-request", "SITE_VIEWER_REQUEST_FUNCTION"],
  ] as const) {
    it(`fails before any aws call without ${missing} for ${flag}`, async () => {
      const env: Record<string, string> = { ...site };
      delete env[missing];
      const value = { "--api": entry, "--static": join(dir, "dist"), "--viewer-request": join(dir, "viewer-request.js") }[flag];
      const { code, calls, stderr } = await run(["deploy", flag, value], env);
      expect(code).not.toBe(0);
      expect(stderr).toContain(missing);
      expect(calls).toEqual([]);
    });
  }

  it("refuses a deploy with none of --api, --static and --viewer-request", async () => {
    const { code, calls, stderr } = await run(["deploy"], site);
    expect(code).not.toBe(0);
    expect(stderr).toContain("--api <entry>, --static <dir> and --viewer-request <file.js>");
    expect(calls).toEqual([]);
  });

  it("refuses an empty --static directory before any aws call, as the sync would delete the site", async () => {
    await rm(join(dir, "dist", "index.html"));
    const { code, calls, stderr } = await run(["deploy", "--api", entry, "--static", join(dir, "dist")], site);
    expect(code).not.toBe(0);
    expect(stderr).toContain("missing or empty");
    expect(calls).toEqual([]);
  });

  it("stops with the reason when the function update fails", async () => {
    const { error, calls } = await runHere(
      { api: entry, static: join(dir, "dist") },
      { ...site, AWS_STUB_STATUSES: "InProgress,Failed:bad zip" },
    );
    expect(error?.message).toContain("bad zip");
    expect(steps(calls)).toEqual(["lambda update-function-code", "lambda get-function", "lambda get-function"]);
  });

  it("stops when the function update does not finish in time", async () => {
    const { error, calls } = await runHere(
      { api: entry, static: join(dir, "dist") },
      { ...site, AWS_STUB_STATUSES: "InProgress" },
      200,
    );
    expect(error?.message).toContain("did not finish in 0.2 seconds: LastUpdateStatus is InProgress");
    expect(steps(calls).filter((s) => s !== "lambda get-function")).toEqual(["lambda update-function-code"]);
  });

  it("stops at the first failed step", async () => {
    const { code, calls } = await run(["deploy", "--static", join(dir, "dist")], { ...site, AWS_STUB_FAIL: "s3 sync" });
    expect(code).not.toBe(0);
    expect(steps(calls)).toEqual(["s3 sync"]);
  });
});

// A Lambda function URL event: payload format 2.0.
function urlEvent(method: string, path: string, body?: string) {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: { host: "abc.lambda-url.ap-southeast-6.on.aws", "content-type": "application/json" },
    requestContext: {
      accountId: "123456789012",
      apiId: "abc",
      domainName: "abc.lambda-url.ap-southeast-6.on.aws",
      domainPrefix: "abc",
      http: { method, path, protocol: "HTTP/1.1", sourceIp: "203.0.113.1", userAgent: "test" },
      requestId: "id",
      routeKey: "$default",
      stage: "$default",
      time: "28/Nov/2026:00:00:00 +0000",
      timeEpoch: 0,
    },
    body,
    isBase64Encoded: false,
  };
}
