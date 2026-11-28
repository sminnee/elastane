import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  DescribeTableCommand,
  DynamoDBClient,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactGetCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { ClassicLevel } from "classic-level";
import { type Index, localDynamoDB } from "../src/index.js";
import { ensureTable } from "../src/local-dynamodb/table.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const indexes: Index[] = [{ name: "byEmail", hashKey: "email", rangeKey: "joined", rangeKeyType: "N" }];

// localDynamoDB() sets process.env, so each test starts from the same one.
const original = { ...process.env };
function reset() {
  for (const name of Object.keys(process.env)) if (!(name in original)) delete process.env[name];
  Object.assign(process.env, original);
}
afterEach(reset);
for (const name of ["ELASTANE_TABLE", "AWS_ENDPOINT_URL_DYNAMODB", "AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_PROFILE", "AWS_LAMBDA_FUNCTION_NAME", "ELASTANE_DATA_DIR"]) {
  delete original[name];
  delete process.env[name];
}

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "elastane-dynamodb-"));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

// The app's own client: made after localDynamoDB(), with no config.
const appClient = () => DynamoDBDocumentClient.from(new DynamoDBClient({}));

// The same SDK calls run on dynalite, and on DynamoDB Local when
// ELASTANE_TEST_DYNAMODB_ENDPOINT is set, as in CI.
const endpoint = process.env.ELASTANE_TEST_DYNAMODB_ENDPOINT;
const backends: { name: string; setup: () => Promise<void> }[] = [
  { name: "dynalite", setup: async () => void (await localDynamoDB({ dir: join(dir, "shared"), indexes })) },
];
if (endpoint) {
  const table = `elastane-test-${process.pid}-${Date.now()}`;
  let created = false;
  backends.push({
    name: "DynamoDB Local",
    async setup() {
      Object.assign(process.env, {
        ELASTANE_TABLE: table,
        AWS_ENDPOINT_URL_DYNAMODB: endpoint,
        AWS_REGION: "us-east-1",
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
      });
      if (!created) {
        await ensureTable(new DynamoDBClient({}), table, indexes, join(dir, "unused-backup.json"));
        created = true;
      }
      // With ELASTANE_TABLE set, this changes nothing.
      await localDynamoDB({ dir: join(dir, "unused") });
    },
  });
}

describe.each(backends)("the plain SDK on $name", (backend) => {
  let db: DynamoDBDocumentClient;
  let TableName: string;
  // Each test gets its own partition.
  let pk: string;
  let n = 0;
  beforeEach(async () => {
    await backend.setup();
    db = appClient();
    TableName = process.env.ELASTANE_TABLE!;
    pk = `p${++n}`;
  });

  it("runs an update, a failed condition and a transaction", async () => {
    for (let i = 0; i < 2; i++) {
      await db.send(
        new UpdateCommand({ TableName, Key: { pk, sk: "count" }, UpdateExpression: "ADD n :one", ExpressionAttributeValues: { ":one": 1 } }),
      );
    }
    expect((await db.send(new GetCommand({ TableName, Key: { pk, sk: "count" } }))).Item).toEqual({ pk, sk: "count", n: 2 });

    const once = new PutCommand({ TableName, Item: { pk, sk: "once" }, ConditionExpression: "attribute_not_exists(pk)" });
    await db.send(once);
    await expect(db.send(once)).rejects.toMatchObject({ name: "ConditionalCheckFailedException" });

    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          { Put: { TableName, Item: { pk, sk: "order", total: 5 }, ConditionExpression: "attribute_not_exists(pk)" } },
          {
            Update: {
              TableName,
              Key: { pk, sk: "count" },
              UpdateExpression: "ADD n :one",
              ConditionExpression: "n = :two",
              ExpressionAttributeValues: { ":one": 1, ":two": 2 },
            },
          },
          { ConditionCheck: { TableName, Key: { pk, sk: "once" }, ConditionExpression: "attribute_exists(pk)" } },
        ],
      }),
    );
    const { Responses } = await db.send(
      new TransactGetCommand({
        TransactItems: [
          { Get: { TableName, Key: { pk, sk: "order" } } },
          { Get: { TableName, Key: { pk, sk: "count" } } },
          { Get: { TableName, Key: { pk, sk: "absent" } } },
        ],
      }),
    );
    expect(Responses?.map((r) => r.Item)).toEqual([{ pk, sk: "order", total: 5 }, { pk, sk: "count", n: 3 }, undefined]);
  });

  it("cancels a transaction with a failed condition, and writes none of it", async () => {
    await db.send(new PutCommand({ TableName, Item: { pk, sk: "a", v: 1 } }));
    const error = await db
      .send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName, Item: { pk, sk: "b", v: 1 } } },
            {
              Delete: {
                TableName,
                Key: { pk, sk: "a" },
                ConditionExpression: "v = :v",
                ExpressionAttributeValues: { ":v": 2 },
                ReturnValuesOnConditionCheckFailure: "ALL_OLD",
              },
            },
          ],
        }),
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionCanceledException);
    const reasons = (error as TransactionCanceledException).CancellationReasons;
    expect(reasons?.map((r) => r.Code)).toEqual(["None", "ConditionalCheckFailed"]);
    expect(reasons?.[1]?.Item).toEqual({ pk: { S: pk }, sk: { S: "a" }, v: { N: "1" } });
    expect((await db.send(new GetCommand({ TableName, Key: { pk, sk: "b" } }))).Item).toBeUndefined();
    expect((await db.send(new GetCommand({ TableName, Key: { pk, sk: "a" } }))).Item).toEqual({ pk, sk: "a", v: 1 });
  });

  it("refuses a transaction with two operations on one item", async () => {
    await expect(
      db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName, Item: { pk, sk: "a" } } },
            { Delete: { TableName, Key: { pk, sk: "a" } } },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: "ValidationException" });
  });

  // The shim finds a type error only as it writes, so it puts back what it
  // wrote. DynamoDB writes nothing.
  it("puts back the earlier writes of a transaction whose later write fails", async () => {
    await db.send(new PutCommand({ TableName, Item: { pk: pk, sk: "a", v: 1 } }));
    await db.send(new PutCommand({ TableName, Item: { pk: pk, sk: "name", v: "text" } }));
    await expect(
      db.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName, Item: { pk: pk, sk: "a", v: 2 } } },
            { Put: { TableName, Item: { pk: pk, sk: "b", v: 2 } } },
            {
              Update: {
                TableName,
                Key: { pk: pk, sk: "name" },
                UpdateExpression: "ADD v :one",
                ExpressionAttributeValues: { ":one": 1 },
              },
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: "ValidationException" });
    const { Items } = await db.send(
      new QueryCommand({ TableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk } }),
    );
    expect(Items).toEqual([
      { pk: pk, sk: "a", v: 1 },
      { pk: pk, sk: "name", v: "text" },
    ]);
  });

  it("refuses a placeholder that no expression uses", async () => {
    await expect(
      db.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName,
                Key: { pk, sk: "a" },
                UpdateExpression: "SET v = :v",
                ExpressionAttributeValues: { ":v": 1, ":unused": 2 },
              },
            },
          ],
        }),
      ),
    ).rejects.toMatchObject({ name: "ValidationException" });
    expect((await db.send(new GetCommand({ TableName, Key: { pk, sk: "a" } }))).Item).toBeUndefined();
  });

  it("cancels on a failed condition on an absent item, with no ALL_OLD item", async () => {
    const error = await db
      .send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: { TableName, Item: { pk, sk: "child" } } },
            {
              ConditionCheck: {
                TableName,
                Key: { pk, sk: "parent" },
                ConditionExpression: "attribute_exists(#sk)",
                ExpressionAttributeNames: { "#sk": "sk" },
                ReturnValuesOnConditionCheckFailure: "ALL_OLD",
              },
            },
          ],
        }),
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TransactionCanceledException);
    const reasons = (error as TransactionCanceledException).CancellationReasons;
    expect(reasons?.map((r) => [r.Code, r.Item])).toEqual([
      ["None", undefined],
      ["ConditionalCheckFailed", undefined],
    ]);
    expect((await db.send(new GetCommand({ TableName, Key: { pk, sk: "child" } }))).Item).toBeUndefined();
  });

  it("lets one of two racing transactions create an item", async () => {
    const create = (by: string) =>
      db.send(
        new TransactWriteCommand({
          TransactItems: [{ Put: { TableName, Item: { pk, sk: "lock", by }, ConditionExpression: "attribute_not_exists(pk)" } }],
        }),
      );
    const results = await Promise.allSettled([create("a"), create("b")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("loses no write outside a transaction that lands during a condition check", async () => {
    await db.send(new PutCommand({ TableName, Item: { pk, sk: "count", n: 0 } }));
    const adds = Array.from({ length: 100 }, () =>
      db.send(new UpdateCommand({ TableName, Key: { pk, sk: "count" }, UpdateExpression: "ADD n :one", ExpressionAttributeValues: { ":one": 1 } })),
    );
    const checks = Array.from({ length: 30 }, (_, i) =>
      db.send(
        new TransactWriteCommand({
          TransactItems: [
            { ConditionCheck: { TableName, Key: { pk, sk: "count" }, ConditionExpression: "attribute_exists(n)" } },
            { Put: { TableName, Item: { pk, sk: `check${i}` } } },
          ],
        }),
      ),
    );
    await Promise.all([...adds, ...checks]);
    expect((await db.send(new GetCommand({ TableName, Key: { pk, sk: "count" } }))).Item?.n).toBe(100);
  });

  it("queries a global secondary index", async () => {
    await db.send(new PutCommand({ TableName, Item: { pk, sk: "user", email: `${pk}@example.com`, joined: 7 } }));
    const { Items } = await db.send(
      new QueryCommand({
        TableName,
        IndexName: "byEmail",
        KeyConditionExpression: "email = :e AND joined > :j",
        ExpressionAttributeValues: { ":e": `${pk}@example.com`, ":j": 0 },
      }),
    );
    expect(Items).toEqual([{ pk, sk: "user", email: `${pk}@example.com`, joined: 7 }]);
  });
});

describe("localDynamoDB()", () => {
  it("makes the tofu/site table, with the indexes", async () => {
    await localDynamoDB({ dir: join(dir, "shared"), indexes });
    const { Table } = await new DynamoDBClient({}).send(new DescribeTableCommand({ TableName: process.env.ELASTANE_TABLE }));
    expect(Table?.KeySchema).toEqual([
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ]);
    expect(Table?.GlobalSecondaryIndexes?.map((g) => [g.IndexName, g.KeySchema, g.Projection])).toEqual([
      [
        "byEmail",
        [
          { AttributeName: "email", KeyType: "HASH" },
          { AttributeName: "joined", KeyType: "RANGE" },
        ],
        { ProjectionType: "ALL" },
      ],
    ]);
  });

  it("keeps the items when the indexes change", async () => {
    const own = join(dir, "reindex");
    await localDynamoDB({ dir: own });
    // More than one batch of 25.
    for (let i = 0; i < 26; i++) {
      await appClient().send(new PutCommand({ TableName: process.env.ELASTANE_TABLE, Item: { pk: "u", sk: `${i}`, email: "a@b" } }));
    }
    await localDynamoDB({ dir: own, indexes: [{ name: "byEmail", hashKey: "email" }] });
    const { Items } = await appClient().send(
      new QueryCommand({
        TableName: process.env.ELASTANE_TABLE,
        IndexName: "byEmail",
        KeyConditionExpression: "email = :e",
        ExpressionAttributeValues: { ":e": "a@b" },
      }),
    );
    expect(Items).toHaveLength(26);
    expect(existsSync(join(own, "dynamodb-backup.json"))).toBe(false);
  });

  it("refuses new indexes that an item's attribute type breaks, and keeps the table", async () => {
    const own = join(dir, "reindex-type");
    await localDynamoDB({ dir: own });
    await appClient().send(new PutCommand({ TableName: process.env.ELASTANE_TABLE, Item: { pk: "u", sk: "1", joined: "yesterday" } }));
    await expect(
      localDynamoDB({ dir: own, indexes: [{ name: "byJoined", hashKey: "joined", hashKeyType: "N" }] }),
    ).rejects.toThrow("the item pk=u sk=1 has joined of type S, but an index needs N");
    const { Item } = await appClient().send(new GetCommand({ TableName: process.env.ELASTANE_TABLE, Key: { pk: "u", sk: "1" } }));
    expect(Item).toEqual({ pk: "u", sk: "1", joined: "yesterday" });
  });

  it("waits for another process to let go of the directory", async () => {
    const own = join(dir, "locked", "dynamodb");
    const holder = new ClassicLevel(own, { createIfMissing: true });
    await holder.open();
    setTimeout(() => void holder.close(), 500);
    const started = Date.now();
    await localDynamoDB({ dir: join(dir, "locked") });
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
  });

  it("refuses an index that gives a key attribute another type", async () => {
    await expect(localDynamoDB({ dir: join(dir, "shared"), indexes: [{ name: "bySk", hashKey: "sk", hashKeyType: "N" }] })).rejects.toThrow(
      /sk is type S/,
    );
  });

  it("refuses an index name DynamoDB refuses, and a range key that is the hash key", async () => {
    const shared = join(dir, "shared");
    await expect(localDynamoDB({ dir: shared, indexes: [{ name: "ab", hashKey: "x" }] })).rejects.toThrow("index name");
    await expect(localDynamoDB({ dir: shared, indexes: [{ name: "byX", hashKey: "x", rangeKey: "x" }] })).rejects.toThrow(
      "rangeKey and hashKey are both x",
    );
  });

  it("keeps the data in <dir>/dynamodb when the process restarts", async () => {
    const own = join(dir, "restart");
    const script = `
      import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
      import { localDynamoDB } from "./src/index.ts";
      await localDynamoDB({ dir: ${JSON.stringify(own)} });
      await new DynamoDBClient({}).send(new PutItemCommand({
        TableName: process.env.ELASTANE_TABLE, Item: { pk: { S: "kept" }, sk: { S: "1" } },
      }));
    `;
    await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: root });
    await localDynamoDB({ dir: own });
    const { Item } = await appClient().send(new GetCommand({ TableName: process.env.ELASTANE_TABLE, Key: { pk: "kept", sk: "1" } }));
    expect(Item).toEqual({ pk: "kept", sk: "1" });
  });

  it("shares one server between calls with the same directory", async () => {
    const first = await localDynamoDB({ dir: join(dir, "shared"), indexes });
    const second = await localDynamoDB({ dir: join(dir, "shared"), indexes });
    expect(second.endpoint).toBe(first.endpoint);
    expect(second.endpoint).toBe(process.env.AWS_ENDPOINT_URL_DYNAMODB);
  });

  it("uses ELASTANE_DATA_DIR when no dir is given", async () => {
    process.env.ELASTANE_DATA_DIR = join(dir, "shared");
    const viaEnv = await localDynamoDB({ indexes });
    for (const name of ["ELASTANE_TABLE", "AWS_ENDPOINT_URL_DYNAMODB"]) delete process.env[name];
    expect((await localDynamoDB({ dir: join(dir, "shared"), indexes })).endpoint).toBe(viaEnv.endpoint);
  });

  it("starts nothing and changes no variable when ELASTANE_TABLE is set", async () => {
    process.env.ELASTANE_TABLE = "mine";
    const before = { ...process.env };
    expect(await localDynamoDB({ dir: join(dir, "never") })).toEqual({ table: "mine", endpoint: undefined });
    expect(process.env).toEqual(before);
    expect(existsSync(join(dir, "never"))).toBe(false);
  });

  it("sets the region and dummy credentials only when they are unset", async () => {
    await localDynamoDB({ dir: join(dir, "shared"), indexes });
    expect([process.env.AWS_REGION, process.env.AWS_ACCESS_KEY_ID]).toEqual(["us-east-1", "local"]);

    reset();
    Object.assign(process.env, { AWS_REGION: "ap-southeast-6", AWS_ACCESS_KEY_ID: "AKIAMINE", AWS_SECRET_ACCESS_KEY: "secret" });
    await localDynamoDB({ dir: join(dir, "shared"), indexes });
    expect([process.env.AWS_REGION, process.env.AWS_ACCESS_KEY_ID, process.env.AWS_SECRET_ACCESS_KEY]).toEqual([
      "ap-southeast-6",
      "AKIAMINE",
      "secret",
    ]);

    reset();
    process.env.AWS_PROFILE = "dev";
    await localDynamoDB({ dir: join(dir, "shared"), indexes });
    expect(process.env.AWS_ACCESS_KEY_ID).toBeUndefined();
  });

  it("throws inside Lambda", async () => {
    process.env.AWS_LAMBDA_FUNCTION_NAME = "fn";
    process.env.ELASTANE_TABLE = "site";
    await expect(localDynamoDB()).rejects.toThrow("localDynamoDB() is for dev: in AWS, tofu/site sets ELASTANE_TABLE");
  });
});
