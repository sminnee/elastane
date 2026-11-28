// The app of the README's sketch: plain AWS SDK calls, the same in dev and
// in AWS.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { Hono } from "hono";

export function createApp() {
  const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const TableName = process.env.ELASTANE_TABLE;

  const app = new Hono().basePath("/api");
  app.get("/entries", async (c) => {
    const { Items = [] } = await db.send(
      new QueryCommand({
        TableName,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": "entries" },
        ScanIndexForward: false,
        Limit: 20,
      }),
    );
    return c.json(Items.map((i) => i.entry));
  });
  app.post("/entries", async (c) => {
    const entry = await c.req.json();
    await db.send(new PutCommand({ TableName, Item: { pk: "entries", sk: new Date().toISOString(), entry } }));
    return c.body(null, 201);
  });
  return app;
}
