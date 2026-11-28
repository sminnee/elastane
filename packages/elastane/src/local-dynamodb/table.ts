import {
  type AttributeDefinition,
  BatchWriteItemCommand,
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  type DynamoDBClient,
  type GlobalSecondaryIndex,
  ResourceNotFoundException,
  ScanCommand,
  type TableDescription,
  type AttributeValue,
  type WriteRequest,
} from "@aws-sdk/client-dynamodb";
import { rm, writeFile } from "node:fs/promises";

/** A global secondary index, as in `dynamodb_indexes` of `tofu/site`. */
export interface Index {
  name: string;
  hashKey: string;
  /** Default: "S". */
  hashKeyType?: "S" | "N";
  rangeKey?: string;
  /** Default: "S". */
  rangeKeyType?: "S" | "N";
}

/**
 * Makes the table of `tofu/site`: `pk` (S) hash key, `sk` (S) range key,
 * and the indexes, each projecting all attributes. dynalite cannot add an
 * index to a table, so when the indexes change, the table is made again
 * with its items. Until they are all back, they are also in `backup`.
 */
export async function ensureTable(
  client: DynamoDBClient,
  table: string,
  indexes: Index[],
  backup: string,
): Promise<void> {
  const wanted = schema(table, indexes);
  const current = await describe(client, table);
  if (current && sameIndexes(current, wanted)) return;

  const items = current ? await scan(client, table) : [];
  if (current) {
    // dynalite refuses an item whose index key has another type, so check
    // them all before the table goes.
    checkTypes(items, wanted.AttributeDefinitions);
    await writeFile(backup, JSON.stringify(items));
    await client.send(new DeleteTableCommand({ TableName: table }));
    await until(async () => !(await describe(client, table)));
  }
  await client.send(new CreateTableCommand(wanted));
  await until(async () => (await describe(client, table))?.TableStatus === "ACTIVE");
  try {
    for (let i = 0; i < items.length; i += 25) {
      let requests: Record<string, WriteRequest[]> | undefined = {
        [table]: items.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })),
      };
      while (requests && Object.keys(requests).length) {
        requests = (await client.send(new BatchWriteItemCommand({ RequestItems: requests }))).UnprocessedItems;
      }
    }
  } catch (error) {
    throw new Error(`the local table lost items as it changed its indexes: they are in ${backup}`, { cause: error });
  }
  if (current) await rm(backup, { force: true });
}

function checkTypes(items: Record<string, AttributeValue>[], attributes: AttributeDefinition[]): void {
  for (const item of items) {
    for (const { AttributeName, AttributeType } of attributes) {
      const value = item[AttributeName!];
      const type = value && Object.keys(value)[0];
      if (type && type !== AttributeType) {
        throw new Error(
          `the item pk=${item.pk?.S} sk=${item.sk?.S} has ${AttributeName} of type ${type}, but an index needs ${AttributeType}: change the item or the index`,
        );
      }
    }
  }
}

function schema(table: string, indexes: Index[]) {
  const types = new Map<string, string>([
    ["pk", "S"],
    ["sk", "S"],
  ]);
  const names = new Set<string>();
  const define = (name: string, type: string, index: string) => {
    const known = types.get(name);
    if (known && known !== type) {
      throw new Error(`index ${index}: ${name} is type ${known} elsewhere, not ${type}`);
    }
    types.set(name, type);
  };
  const gsis: GlobalSecondaryIndex[] = indexes.map((index) => {
    if (!/^[A-Za-z0-9_.-]{3,255}$/.test(index.name)) {
      throw new Error(`index name ${JSON.stringify(index.name)} must be 3 to 255 of A-Z, a-z, 0-9, "_", "-" and "."`);
    }
    if (!index.hashKey) throw new Error(`index ${index.name} needs a hashKey`);
    if (index.rangeKey === index.hashKey) throw new Error(`index ${index.name}: rangeKey and hashKey are both ${index.hashKey}`);
    if (names.has(index.name)) throw new Error(`two indexes are named ${index.name}`);
    names.add(index.name);
    define(index.hashKey, index.hashKeyType ?? "S", index.name);
    if (index.rangeKey) define(index.rangeKey, index.rangeKeyType ?? "S", index.name);
    return {
      IndexName: index.name,
      KeySchema: [
        { AttributeName: index.hashKey, KeyType: "HASH" },
        ...(index.rangeKey ? [{ AttributeName: index.rangeKey, KeyType: "RANGE" as const }] : []),
      ],
      Projection: { ProjectionType: "ALL" },
    };
  });
  return {
    TableName: table,
    BillingMode: "PAY_PER_REQUEST" as const,
    AttributeDefinitions: [...types].map(
      ([AttributeName, AttributeType]) => ({ AttributeName, AttributeType }) as AttributeDefinition,
    ),
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" as const },
      { AttributeName: "sk", KeyType: "RANGE" as const },
    ],
    ...(gsis.length ? { GlobalSecondaryIndexes: gsis } : {}),
  };
}

async function describe(client: DynamoDBClient, table: string): Promise<TableDescription | undefined> {
  try {
    return (await client.send(new DescribeTableCommand({ TableName: table }))).Table;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) return undefined;
    throw error;
  }
}

// The indexes and attribute types, in a form to compare.
function sameIndexes(current: TableDescription, wanted: ReturnType<typeof schema>): boolean {
  const shape = (
    attributes: AttributeDefinition[] | undefined,
    gsis: { IndexName?: string; KeySchema?: { AttributeName?: string; KeyType?: string }[] }[] | undefined,
  ) => {
    const types = Object.fromEntries((attributes ?? []).map((a) => [a.AttributeName, a.AttributeType]));
    return JSON.stringify(
      (gsis ?? [])
        .map((g) => [g.IndexName, (g.KeySchema ?? []).map((k) => [k.AttributeName, k.KeyType, types[k.AttributeName!]])])
        .sort(),
    );
  };
  return (
    shape(current.AttributeDefinitions, current.GlobalSecondaryIndexes) ===
    shape(wanted.AttributeDefinitions, wanted.GlobalSecondaryIndexes)
  );
}

async function scan(client: DynamoDBClient, table: string): Promise<Record<string, AttributeValue>[]> {
  const items: Record<string, AttributeValue>[] = [];
  let start: Record<string, AttributeValue> | undefined;
  do {
    const page = await client.send(new ScanCommand({ TableName: table, ExclusiveStartKey: start }));
    items.push(...(page.Items ?? []));
    start = page.LastEvaluatedKey;
  } while (start);
  return items;
}

// dynalite changes a table's status on a timer, even with no delay.
async function until(done: () => Promise<boolean>): Promise<void> {
  for (let i = 0; !(await done()); i++) {
    if (i === 100) throw new Error("the local table did not become ready");
    await new Promise((r) => setTimeout(r, 20));
  }
}
