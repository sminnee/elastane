// TransactWriteItems and TransactGetItems, which dynalite lacks, built from
// the single-item calls it has. One transaction runs at a time. A write
// outside a transaction is not held back, so it can land between the
// condition checks and the writes. A rollback puts back the items as they
// were read, so it can undo such a write. A crash in the middle of the
// writes leaves them half done. For dev only.

import { type Attributes, type Body, type Call, errorName, type Reply, validationError } from "./wire.js";

const KINDS = ["Put", "Update", "Delete", "ConditionCheck"] as const;
type Kind = (typeof KINDS)[number];

interface Step {
  kind: Kind;
  spec: Body;
  table: string;
  key: Attributes;
  /** The item before the transaction, if there was one. */
  before?: Attributes;
}

export interface Transactions {
  write(request: Body): Promise<Reply>;
  get(request: Body): Promise<Reply>;
}

export function transactions(call: Call): Transactions {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  return {
    write: (request) => serial(() => write(call, request)),
    get: (request) => serial(() => get(call, request)),
  };
}

async function write(call: Call, request: Body): Promise<Reply> {
  const items = request.TransactItems;
  const invalid = checkCount(items);
  if (invalid) return invalid;

  const steps: Step[] = [];
  const seen = new Set<string>();
  for (const item of items as Body[]) {
    const kinds = KINDS.filter((k) => item[k] !== undefined);
    if (kinds.length !== 1) {
      return validationError("Each TransactItem must have exactly one of Put, Update, Delete or ConditionCheck");
    }
    const kind = kinds[0]!;
    const spec = item[kind] as Body;
    const unused = unusedPlaceholders(spec);
    if (unused) return validationError(unused);
    const table = spec.TableName as string;
    let key = spec.Key as Attributes;
    if (kind === "Put") {
      const found = await keyOf(call, table, spec.Item as Attributes);
      if ("error" in found) return found.error;
      key = found.key;
    }
    const id = `${table}\u0000${canonical(key)}`;
    if (seen.has(id)) return validationError("Transaction request cannot include multiple operations on one item");
    seen.add(id);
    steps.push({ kind, spec, table, key });
  }

  // Read each item as it is now: for the conditions, ALL_OLD and the rollback.
  for (const step of steps) {
    const reply = await call("GetItem", { TableName: step.table, Key: step.key, ConsistentRead: true });
    if (errorName(reply)) return reply;
    step.before = reply.body.Item as Attributes | undefined;
  }

  // Check every condition before any write.
  const reasons: Body[] = [];
  for (const step of steps) {
    const reason = await check(call, step);
    if ("status" in reason) return reason as Reply;
    reasons.push(reason);
  }
  if (reasons.some((r) => r.Code !== "None")) {
    const codes = reasons.map((r) => r.Code).join(", ");
    return {
      status: 400,
      body: {
        __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
        message: `Transaction cancelled, please refer cancellation reasons for specific reasons [${codes}]`,
        CancellationReasons: reasons,
      },
    };
  }

  // Write, and on an error put back the items written so far.
  const done: Step[] = [];
  for (const step of steps) {
    const reply = await apply(call, step);
    if (errorName(reply)) {
      const failed: string[] = [];
      for (const undone of done.reverse()) {
        if (!(await restore(call, undone))) failed.push(canonical(undone.key));
      }
      if (failed.length) {
        reply.body.message = `${reply.body.message} (and the shim could not put back ${failed.join(", ")})`;
      }
      return reply;
    }
    done.push(step);
  }
  return { status: 200, body: {} };
}

/**
 * Tests a step's condition with a call that changes nothing: a REMOVE of an
 * attribute the item lacks, or a delete of an absent item. Each is guarded
 * on the item's existence as read, and on a guard failure the item is read
 * again and checked again, so a write outside the transaction is never
 * undone.
 */
async function check(call: Call, step: Step): Promise<Body | Reply> {
  const condition = step.spec.ConditionExpression as string | undefined;
  if (condition === undefined) return { Code: "None" };
  const shared = placeholders(step.spec, [condition]);
  const key = Object.keys(step.key)[0]!;
  for (let attempt = 0; attempt < 10; attempt++) {
    const exists = step.before !== undefined;
    const names = {
      ...(shared.ExpressionAttributeNames as Body | undefined),
      "#elastaneKey": key,
      ...(exists ? { "#elastaneAbsent": ABSENT } : {}),
    };
    const guarded = {
      TableName: step.table,
      Key: step.key,
      ConditionExpression: `(${condition}) AND ${exists ? "attribute_exists" : "attribute_not_exists"}(#elastaneKey)`,
      ExpressionAttributeNames: names,
      ...(shared.ExpressionAttributeValues ? { ExpressionAttributeValues: shared.ExpressionAttributeValues } : {}),
    };
    const reply = exists
      ? await call("UpdateItem", { ...guarded, UpdateExpression: "REMOVE #elastaneAbsent" })
      : await call("DeleteItem", guarded);
    const name = errorName(reply);
    if (!name) return { Code: "None" };
    if (name !== "ConditionalCheckFailedException") return reply;

    // The condition failed, or the item came or went since it was read.
    const now = await call("GetItem", { TableName: step.table, Key: step.key, ConsistentRead: true });
    if (errorName(now)) return now;
    const item = now.body.Item as Attributes | undefined;
    step.before = item;
    if ((item !== undefined) === exists) {
      const reason: Body = { Code: "ConditionalCheckFailed", Message: "The conditional request failed" };
      if (step.spec.ReturnValuesOnConditionCheckFailure === "ALL_OLD" && item) reason.Item = item;
      return reason;
    }
  }
  return { status: 500, body: { __type: "com.amazonaws.dynamodb.v20120810#InternalServerError", message: "the item kept changing" } };
}

// An attribute name that no item has.
const ABSENT = "elastane:absent";

function apply(call: Call, { kind, spec, table, key }: Step): Promise<Reply> | Reply {
  switch (kind) {
    case "Put":
      return call("PutItem", { TableName: table, Item: spec.Item });
    case "Update": {
      const expression = spec.UpdateExpression as string;
      return call("UpdateItem", {
        TableName: table,
        Key: key,
        UpdateExpression: expression,
        ...placeholders(spec, [expression]),
      });
    }
    case "Delete":
      return call("DeleteItem", { TableName: table, Key: key });
    case "ConditionCheck":
      return { status: 200, body: {} };
  }
}

// Puts an item back as it was. False when that fails.
async function restore(call: Call, step: Step): Promise<boolean> {
  if (step.kind === "ConditionCheck") return true;
  const reply = step.before
    ? await call("PutItem", { TableName: step.table, Item: step.before })
    : await call("DeleteItem", { TableName: step.table, Key: step.key });
  return !errorName(reply);
}

async function get(call: Call, request: Body): Promise<Reply> {
  const items = request.TransactItems;
  const invalid = checkCount(items);
  if (invalid) return invalid;
  const responses: Body[] = [];
  for (const item of items as Body[]) {
    const spec = item.Get as Body | undefined;
    if (!spec) return validationError("Each TransactItem must have Get");
    const reply = await call("GetItem", { ...spec, ConsistentRead: true });
    if (errorName(reply)) return reply;
    responses.push(reply.body.Item ? { Item: reply.body.Item } : {});
  }
  return { status: 200, body: { Responses: responses } };
}

function checkCount(items: unknown): Reply | undefined {
  if (!Array.isArray(items) || items.length < 1 || items.length > 100) {
    return validationError("TransactItems must have between 1 and 100 items");
  }
  return undefined;
}

// The key attributes of an item, from the table's key schema.
async function keyOf(call: Call, table: string, item: Attributes): Promise<{ key: Attributes } | { error: Reply }> {
  const reply = await call("DescribeTable", { TableName: table });
  if (errorName(reply)) return { error: reply };
  const schema = (reply.body.Table as Body).KeySchema as { AttributeName: string }[];
  return { key: Object.fromEntries(schema.map(({ AttributeName }) => [AttributeName, item[AttributeName]])) };
}

function canonical(key: Attributes): string {
  return JSON.stringify(Object.keys(key).sort().map((k) => [k, key[k]]));
}

const uses = (text: string, token: string) =>
  new RegExp(`${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`).test(text);

// DynamoDB's message for a placeholder that none of the item's expressions use.
function unusedPlaceholders(spec: Body): string | undefined {
  const text = ["ConditionExpression", "UpdateExpression"].map((k) => spec[k] ?? "").join(" ");
  for (const [map, label] of [
    [spec.ExpressionAttributeNames, "ExpressionAttributeNames"],
    [spec.ExpressionAttributeValues, "ExpressionAttributeValues"],
  ] as const) {
    const unused = Object.keys((map as Body | undefined) ?? {}).filter((token) => !uses(text, token));
    if (unused.length) return `Value provided in ${label} unused in expressions: keys: {${unused.join(", ")}}`;
  }
  return undefined;
}

/**
 * The ExpressionAttributeNames and ExpressionAttributeValues that the
 * expressions use. A transaction item shares its placeholders between its
 * condition and its update, but a single-item call refuses one it does not
 * use.
 */
function placeholders(spec: Body, expressions: string[]): Body {
  const text = expressions.join(" ");
  const pick = (map: unknown) => {
    if (!map) return undefined;
    const used = Object.entries(map as Body).filter(([token]) => uses(text, token));
    return used.length ? Object.fromEntries(used) : undefined;
  };
  const names = pick(spec.ExpressionAttributeNames);
  const values = pick(spec.ExpressionAttributeValues);
  return {
    ...(names ? { ExpressionAttributeNames: names } : {}),
    ...(values ? { ExpressionAttributeValues: values } : {}),
  };
}
