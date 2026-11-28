import { mkdir } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { ensureTable, type Index } from "./table.js";
import { type Transactions, transactions } from "./transactions.js";
import { caller, type Reply } from "./wire.js";

export type { Index } from "./table.js";

export interface LocalDynamoDBOptions {
  /** The data directory. Default: ELASTANE_DATA_DIR, else ./data. The table is in `<dir>/dynamodb`. */
  dir?: string;
  /** The global secondary indexes, as in `dynamodb_indexes` of `tofu/site`. */
  indexes?: Index[];
}

export interface LocalDynamoDB {
  /** The table name, also in ELASTANE_TABLE. */
  table: string;
  /** The endpoint, also in AWS_ENDPOINT_URL_DYNAMODB. Unset when ELASTANE_TABLE was set already. */
  endpoint?: string;
}

const TABLE = "site";

// One server for each data directory in this process, and the endpoints
// this process has set.
const servers = new Map<string, Promise<string>>();
const ours = new Set<string>();

/**
 * Starts dynalite, a DynamoDB clone, in this process, makes the table of
 * `tofu/site` in it, and sets the SDK's environment so that a
 * `new DynamoDBClient({})` made after this reaches it. ELASTANE_TABLE holds
 * the table name, as it does in AWS. For dev and tests.
 *
 * With ELASTANE_TABLE set already, by anything but an earlier call in this
 * process, it does nothing: for DynamoDB Local, set ELASTANE_TABLE and
 * AWS_ENDPOINT_URL_DYNAMODB yourself.
 */
export async function localDynamoDB(options: LocalDynamoDBOptions = {}): Promise<LocalDynamoDB> {
  if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
    throw new Error("localDynamoDB() is for dev: in AWS, tofu/site sets ELASTANE_TABLE");
  }
  const env = process.env;
  const setByUs = env.ELASTANE_TABLE === TABLE && ours.has(env.AWS_ENDPOINT_URL_DYNAMODB ?? "");
  if (env.ELASTANE_TABLE && !setByUs) {
    return { table: env.ELASTANE_TABLE, endpoint: env.AWS_ENDPOINT_URL_DYNAMODB };
  }

  const dir = join(resolve(options.dir ?? (process.env.ELASTANE_DATA_DIR || "data")), "dynamodb");
  let server = servers.get(dir);
  if (!server) {
    server = start(dir);
    servers.set(dir, server);
    server.catch(() => servers.delete(dir));
  }
  const endpoint = await server;

  const client = new DynamoDBClient({
    endpoint,
    region: "us-east-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" },
  });
  try {
    await ensureTable(client, TABLE, options.indexes ?? [], `${dir}-backup.json`);
  } finally {
    client.destroy();
  }

  ours.add(endpoint);
  process.env.AWS_ENDPOINT_URL_DYNAMODB = endpoint;
  process.env.ELASTANE_TABLE = TABLE;
  process.env.AWS_REGION ||= "us-east-1";
  // dynalite ignores the keys, so a developer's own credentials work too.
  if (!process.env.AWS_ACCESS_KEY_ID && !process.env.AWS_PROFILE) {
    process.env.AWS_ACCESS_KEY_ID = "local";
    process.env.AWS_SECRET_ACCESS_KEY = "local";
  }
  return { table: TABLE, endpoint };
}

// dynalite on a free local port, with the transactions it lacks in front.
async function start(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  // Dynamic imports: the deploy bundle leaves out dynalite and classic-level,
  // and a Lambda function that imports elastane must still load.
  const { ClassicLevel } = await import("classic-level");
  await waitForLock(dir, ClassicLevel);
  const { default: dynalite } = await import("dynalite");
  const db = dynalite({ path: dir, createTableMs: 0, deleteTableMs: 0, updateTableMs: 0 });
  const dynaliteHandler = db.listeners("request")[0] as RequestListener;

  let shim: Transactions | undefined;
  const server = createServer(async (req, res) => {
    const operation = String(req.headers["x-amz-target"] ?? "").split(".")[1];
    if (operation !== "TransactWriteItems" && operation !== "TransactGetItems") {
      dynaliteHandler(req, res);
      return;
    }
    let request;
    try {
      request = JSON.parse(await text(req));
    } catch {
      return send(res, { status: 400, body: { __type: "com.amazon.coral.service#SerializationException" } });
    }
    try {
      send(res, await (operation === "TransactWriteItems" ? shim!.write(request) : shim!.get(request)));
    } catch (error) {
      console.error("elastane: the transaction shim failed", error);
      send(res, {
        status: 500,
        body: { __type: "com.amazonaws.dynamodb.v20120810#InternalServerError", message: String(error) },
      });
    }
  });
  // The dev server exits without waiting for this one.
  server.unref();
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  shim = transactions(caller(endpoint));
  return endpoint;
}

function send(res: ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { "content-type": "application/x-amz-json-1.0" });
  res.end(JSON.stringify(reply.body));
}

async function text(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Waits until no other process holds the LevelDB store, for at most 10
 * seconds. dynalite cannot open a locked store again, and the error it
 * throws then would end the process.
 */
async function waitForLock(dir: string, Level: typeof import("classic-level").ClassicLevel): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const db = new Level(dir);
    try {
      await db.open();
      await db.close();
      return;
    } catch (error) {
      if (Date.now() > deadline) {
        throw new Error(`another process holds ${dir}: stop it, or give localDynamoDB() another dir`, { cause: error });
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}
