# elastane

elastane is an AWS deployment pattern for simple web projects. It gives a standard set of basic infrastructure that scales down to almost free. It suits side projects, and any site whose traffic is low or uneven.

The architecture is:

- a CloudFront distribution in front of everything;
- an S3 bucket for static content;
- a Node.js Lambda function for the `/api/` URL space;
- a DynamoDB table for persistence.

Local dev swaps these for a Vite dev server and [dynalite](https://github.com/architect/dynalite), a DynamoDB clone that runs in the dev process. The app's data code is the plain AWS SDK, the same in dev and in AWS.

elastane has two parts, which ship from one git tag:

- **`tofu/site`**, an OpenTofu module. It makes the site's AWS resources.
- **`elastane`**, an npm package. It gives the app a local DynamoDB for dev, a dev-server wrapper, a browser `fetch`, and a `deploy` command.

elastane is not a web framework. It expects a pnpm workspace with a [Hono](https://hono.dev) app in `api/` and a Vite app in `web/`. The app stays an ordinary Hono app. elastane adds only what differs in AWS:

| You add | What it does |
| --- | --- |
| `api/src/lambda.ts` | Exports `handle(app)` from `hono/aws-lambda`: the function's entry. |
| `localDynamoDB()` | Dev only: starts a local DynamoDB and points the AWS SDK at it. In AWS, the SDK finds the real table. |
| `fetch` from `elastane/client` | The browser's `fetch` for requests with a body. It adds the body hash that CloudFront needs. |
| `elastane deploy` | Updates the function, syncs the bucket and invalidates the distribution, in CI. |

## Versions

elastane is below 1.0, so any release can break. Use the same version for the npm package and the `ref` of your module source: `elastane@<version>` with `?ref=v<version>`. Each release tag, `v<version>`, matches the version in `packages/elastane/package.json`.

## The project

A site with S3, Lambda and DynamoDB has this shape:

```
my-site/
├── package.json                 private root; devDependency elastane (for the CLI)
├── pnpm-workspace.yaml          packages: [api, web]
├── api/
│   ├── package.json             deps: hono, @hono/node-server, @aws-sdk/client-dynamodb,
│   │                            @aws-sdk/lib-dynamodb, elastane. dev: tsx watch src/server.ts
│   ├── src/app.ts               createApp() → new Hono().basePath('/api'), plain SDK calls
│   ├── src/app.test.ts          localDynamoDB({ dir: <temp dir> }), then app.request(...)
│   ├── src/server.ts            local dev: localDynamoDB(), then serve({ fetch: local(app.fetch) })
│   ├── src/lambda.ts            AWS: export const handler = handle(app)
│   └── data/                    the local table (gitignored)
├── web/
│   ├── package.json             deps: elastane, react, vite. dev: vite
│   ├── vite.config.ts           server.proxy: { '/api': API_URL }
│   └── src/…                    calls /api/* with elastane/client's fetch
└── .github/workflows/deploy.yml
```

The app reads and writes the table with the AWS SDK, as in any DynamoDB tutorial. It makes its client with no config, and takes the table name from `ELASTANE_TABLE`:

```ts
// api/src/app.ts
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
```

Two entries build the same app. `server.ts` is for local dev. It starts the local DynamoDB first, then imports the app:

```ts
// api/src/server.ts
import { serve } from "@hono/node-server";
import { local, localDynamoDB } from "elastane";

await localDynamoDB(); // before the app makes its client
const { createApp } = await import("./app.js");
const app = createApp();
serve({ fetch: local(app.fetch), port: Number(process.env.API_PORT ?? 3000) });
```

The order matters. An SDK client reads its endpoint and region from the environment when it is made. A static `import { createApp } from "./app.js"` runs before `localDynamoDB()`, so a client made at the module's top level would point at AWS.

`lambda.ts` is the deployed function. `elastane deploy --api` bundles it. It does not import elastane:

```ts
// api/src/lambda.ts
import { handle } from "hono/aws-lambda";
import { createApp } from "./app.js";

export const handler = handle(createApp()); // ELASTANE_TABLE is set by tofu/site
```

The browser uses elastane's `fetch` for each request with a body. A GET can use the global `fetch`:

```ts
// web/src/guestbook.ts
import { fetch } from "elastane/client";
await fetch("/api/entries", { method: "POST", body: JSON.stringify(entry) });
```

### Without Hono

Hono is the easier path, but elastane does not need it. The Lambda entry must export a function named `handler`. It takes a function URL event, which is the API Gateway HTTP API event, payload format 2.0. It returns the response:

```ts
// api/src/lambda.ts
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export async function handler(event: {
  rawPath: string;
  requestContext: { http: { method: string } };
  body?: string;
}) {
  if (event.requestContext.http.method === "GET" && event.rawPath === "/api/entries") {
    const { Items } = await db.send(
      new QueryCommand({
        TableName: process.env.ELASTANE_TABLE,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": "entries" },
      }),
    );
    return { statusCode: 200, headers: { "content-type": "application/json" }, body: JSON.stringify(Items) };
  }
  return { statusCode: 404, body: "not found" };
}
```

`localDynamoDB()`, `local()`, `elastane/client` and `elastane deploy` work the same with or without Hono.

## Local dev

Run `pnpm -r --parallel dev`. The `api` package runs `tsx watch src/server.ts`. The `web` package runs `vite`, which proxies `/api` to the api. Dev needs no AWS account, Docker or credentials.

`localDynamoDB()` keeps the table in `api/data/dynamodb/`, so the data stays when `tsx watch` restarts the server. Delete that directory to reset it.

`local()` returns 403 for a POST or PUT whose body has no correct `x-amz-content-sha256` header. CloudFront refuses the same request in AWS. So a body sent without elastane's `fetch` fails in dev, not after a deploy.

In AWS, CloudFront does what the Vite proxy does. `/api/*` goes to the function, and every other path goes to the bucket that holds `web/dist/`. The path reaches the function unchanged, so `basePath('/api')` routes the same in both.

## The table

An app has one table, and every kind of item lives in it. [Designing an app's data in DynamoDB](docs/dynamodb-design.md) says how to lay out its keys and indexes, for a developer who knows SQL.

In AWS, `tofu/site` makes the table and sets `ELASTANE_TABLE` on the function. The SDK finds the table by its normal rules: the function's region and its execution role.

In dev, `localDynamoDB()` starts dynalite in the dev process, on a free port. It makes a table with the `tofu/site` schema, then sets these variables, so that a `new DynamoDBClient({})` made after it reaches that table:

| Variable | Value |
| --- | --- |
| `ELASTANE_TABLE` | `site`, the local table's name. |
| `AWS_ENDPOINT_URL_DYNAMODB` | The local endpoint, such as `http://127.0.0.1:41235`. |
| `AWS_REGION` | `us-east-1`, only when it is not set. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | `local`, only when neither `AWS_ACCESS_KEY_ID` nor `AWS_PROFILE` is set. dynalite does not check the keys. |

| Option | Default | Meaning |
| --- | --- | --- |
| `dir` | `ELASTANE_DATA_DIR`, else `./data` | The data is in `<dir>/dynamodb`. Calls with the same `dir` in one process share one server. A second process on the same `dir` waits up to 10 seconds for the first to stop. |
| `indexes` | `[]` | The global secondary indexes, as in `dynamodb_indexes` of `tofu/site`. |

- The table has `pk` (string) as its hash key and `sk` (string) as its range key. Use other attribute names in an index.
- When `indexes` changes, `localDynamoDB()` makes the local table again and copies its items into it. It refuses the change when an item's attribute has another type than a new index key. Until the copy is done, the items are also in `<dir>/dynamodb-backup.json`.
- With `ELASTANE_TABLE` already set, by anything but an earlier `localDynamoDB()` in the same process, it starts nothing and changes no variable.
- Inside Lambda, `localDynamoDB()` throws "localDynamoDB() is for dev: in AWS, tofu/site sets ELASTANE_TABLE".

In tests, call `await localDynamoDB({ dir })` with a temp dir in `beforeAll`, before the app makes its client.

### Indexes

Declare each index twice: in `tofu/site` for AWS, and in `localDynamoDB()` for dev. Each index projects all attributes. A key type is `S` (the default) or `N`.

```hcl
module "site" {
  # ...
  dynamodb_indexes = [
    { name = "byEmail", hash_key = "email" },
    { name = "byOwner", hash_key = "owner", range_key = "created", range_key_type = "N" },
  ]
}
```

```ts
await localDynamoDB({
  indexes: [
    { name: "byEmail", hashKey: "email" },
    { name: "byOwner", hashKey: "owner", rangeKey: "created", rangeKeyType: "N" },
  ],
});
```

### TTL

The table deletes an item some time after the epoch seconds in its `ttl` attribute. In AWS that can take days. dynalite never deletes it. So filter on `ttl` when you read, for example `FilterExpression: "attribute_not_exists(#ttl) OR #ttl > :now"`.

### What dynalite does not do

dynalite has DynamoDB's API, with these gaps:

- elastane adds `TransactWriteItems` and `TransactGetItems`, which dynalite lacks. It checks every condition first, then writes, and one transaction runs at a time. It is not isolated as DynamoDB's is: a write outside a transaction can land between its checks and its writes.
- No PartiQL (`ExecuteStatement`), no streams and no `UpdateTimeToLive`.
- dynalite is a clone, so a rare edge case can differ from DynamoDB. elastane's CI runs its tests on both.

For DynamoDB Local instead, start it, create the table, and set `ELASTANE_TABLE` and `AWS_ENDPOINT_URL_DYNAMODB` before the dev server starts. Then `localDynamoDB()` does nothing.

## Standalone setup

These steps make a site in your own AWS account, without other infrastructure. They use the example root in [`tofu/examples/standalone`](tofu/examples/standalone). Copy that root into your infra repo, and change its module sources to the git form, with `<version>` as the elastane version you use:

```hcl
module "site" {
  source = "git::https://github.com/sminnee/elastane//tofu/site?ref=v<version>"
  # ...
}

module "roles" {
  source = "git::https://github.com/sminnee/elastane//tofu/github-roles?ref=v<version>"
  # ...
}
```

The example's inputs:

| Input | Default |
| --- | --- |
| `name`, `domain`, `github_repo` | — |
| `custom_domain` | `false` |
| `github_oidc_provider_arn` | `null` |
| `github_environment` | `site` |
| `region` | `ap-southeast-6` |
| `s3`, `lambda`, `dynamodb` | `true` |
| `dynamodb_indexes` | `[]` |
| `viewer_request_function` | `false` |
| `error_page` | `null` |

If you change `region`, change `aws-region` in the deploy workflow too. The certificate is in `us-east-1`, because CloudFront needs it there.

1. Apply the root with `custom_domain = false`:

   ```sh
   tofu apply -var name=guestbook -var domain=guestbook.example.com \
     -var github_repo=you/guestbook -var custom_domain=false
   ```

   The account can have only one GitHub OIDC provider. If it has one, give its ARN in `github_oidc_provider_arn`, and the root does not make another.
2. Add two DNS records: the CNAMEs in the output `certificate_validation_records`, and a CNAME from your domain to the output `site_cname`.
3. Apply again with `custom_domain = true`. The apply waits until the certificate is issued.
4. In the site repo, create a GitHub Environment named `site`. Give it a deployment branch policy that allows only `main`. The publish role trusts every job in this Environment, so the branch policy is what limits deploys to `main`.
5. Put the variables from the output `github_environment_variables` in the Environment:

   ```sh
   tofu output -json github_environment_variables |
     jq -r 'to_entries[] | "\(.key) \(.value)"' |
     while read -r k v; do gh variable set "$k" --env site --body "$v" --repo you/guestbook; done
   ```

Until the first deploy, every function path answers 503 "not deployed". A later `tofu apply` does not replace deployed code.

### `tofu/site` inputs

`tofu/site` needs two providers: `aws` and `aws.us_east_1`, for the certificate. The standalone root sets both. It needs AWS provider 6.28 or later.

| Input | Default | Meaning |
| --- | --- | --- |
| `name` | — | A lowercase DNS label. The bucket is `<name>-<account id>`, at most 63 characters. |
| `domain` | — | The site's hostname. |
| `custom_domain` | `false` | Serve `domain` with the site certificate. |
| `s3` | `true` | A bucket for static files. |
| `lambda` | `false` | A function: `/api/*` with `s3`, every path without it. Needs `function_role_arn`. |
| `dynamodb` | `false` | A table for the function. Needs `lambda`. |
| `dynamodb_indexes` | `[]` | Global secondary indexes: `name`, `hash_key`, and optional `range_key`, `hash_key_type`, `range_key_type` (`S` or `N`). Needs `dynamodb`. |
| `function_role_arn` | `null` | The execution role. `tofu/github-roles` makes one. |
| `lambda_memory`, `lambda_timeout` | `256`, `10` | MB and seconds. |
| `price_class` | `PriceClass_All` | CloudFront price class. |
| `viewer_request_function` | `false` | A CloudFront Function, `<name>-viewer-request`, for the site's own rewrites. Needs a `name` of at most 49 characters. See [Viewer-request function](#viewer-request-function). |
| `error_page` | `null` | `{ path, status }`: the page for a missing key, with status 404, or 200 for a single-page app. Needs `lambda = false`. See [Missing pages](#missing-pages). |

The outputs are `bucket_name`, `bucket_arn`, `distribution_id`, `distribution_arn`, `distribution_domain_name`, `function_name`, `function_arn`, `table_name`, `table_arn`, `log_group_arn`, `viewer_request_function_name`, `viewer_request_function_arn` and `certificate_validation_records`. Each is null when its component is off.

### `tofu/github-roles` inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `name` | — | As given to `tofu/site`. The roles are `<name>-publish` and `<name>-function`. |
| `github_oidc_provider_arn` | — | The account's GitHub OIDC provider. |
| `github_repo`, `github_environment` | — | The repo (`owner/name`) and the Environment whose jobs can assume `<name>-publish`. |
| `s3`, `lambda`, `dynamodb` | `true`, `false`, `false` | The site's components, as given to `tofu/site`. |
| `distribution_arn` | — | From `tofu/site`'s outputs. |
| `bucket_arn`, `function_arn`, `log_group_arn`, `table_arn` | `null` | From `tofu/site`'s outputs, for the components that are on. |
| `viewer_request_function` | `false` | The site has a viewer-request function. The publish role may update and publish it. |
| `viewer_request_function_arn` | `null` | From `tofu/site`'s outputs. Needed with `viewer_request_function`. |

The outputs are `publish_role_arn`, and `function_role_arn` for `tofu/site`'s `function_role_arn`.

## Deploy

Each push to `main` runs this workflow. It builds `web/`. Then `elastane deploy` does these steps:

1. It bundles `api/src/lambda.ts` with all its dependencies and updates the function.
2. It waits until the update succeeds, for at most 5 minutes.
3. It syncs `web/dist/` to the bucket, and deletes files that are not in `web/dist/`.
4. With `--viewer-request`, it updates the viewer-request function's code and publishes it.
5. It invalidates `/*` on the distribution.

The function goes first, so new pages never call an old API. The viewer-request function follows the sync, so a rewrite can point at files the sync has just added. The deploy stops at the first failed step. If the viewer-request step fails, the new files are live under the old rule, with no invalidation; run the deploy again.

```yaml
name: deploy
on:
  push: { branches: [main] }
  workflow_dispatch:
permissions: { id-token: write, contents: read }
concurrency: deploy
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: site
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm --filter web build
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ vars.AWS_PUBLISH_ROLE_ARN }}
          aws-region: ap-southeast-6
      - run: pnpm exec elastane deploy --api api/src/lambda.ts --static web/dist --viewer-request infra/viewer-request.js
        env:
          SITE_BUCKET: ${{ vars.SITE_BUCKET }}
          SITE_DISTRIBUTION_ID: ${{ vars.SITE_DISTRIBUTION_ID }}
          SITE_FUNCTION_NAME: ${{ vars.SITE_FUNCTION_NAME }}
          SITE_VIEWER_REQUEST_FUNCTION: ${{ vars.SITE_VIEWER_REQUEST_FUNCTION }}
```

A site without S3 has no `web/`, so it drops the build and `--static`. A site without Lambda drops `--api`. A site without a viewer-request function drops `--viewer-request` and its variable.

| Flag | Needs | Does |
| --- | --- | --- |
| `--api <entry>` | `SITE_FUNCTION_NAME` | Bundles the entry, updates the function, waits for the update. |
| `--static <dir>` | `SITE_BUCKET` | Syncs the directory to the bucket. |
| `--viewer-request <file.js>` | `SITE_VIEWER_REQUEST_FUNCTION` | Updates the viewer-request function's code and publishes it. |
| (always) | `SITE_DISTRIBUTION_ID` | Invalidates `/*`. |

Give at least one of `--api`, `--static` and `--viewer-request`. A missing variable, a missing or empty `--static` directory, or a missing or empty `--viewer-request` file stops the deploy before any `aws` call.

The sync deletes the files of the previous build at once. A visitor who has the old `index.html` open can then get 403 for an old asset, until the page reloads.

`elastane deploy` runs the `aws` CLI, which GitHub's runners have. It needs only the publish role's actions.

### Viewer-request function

The distribution's default root object, `index.html`, applies only at `/`. A request for `/posts/hello/` asks S3 for the key `posts/hello/`, which does not exist, so S3 answers 403. A static site with such URLs needs a rewrite to `/posts/hello/index.html`. That rule belongs to the site, so the site repo owns the code.

With `viewer_request_function = true`, `tofu/site` makes a CloudFront Function, `<name>-viewer-request`, on each viewer request of the default cache behaviour. With S3, `/api/*` does not run it; without S3, every path does. Its first code passes each request through. The site's deploy replaces the code with `--viewer-request <file.js>`: JavaScript for the `cloudfront-js-2.0` runtime, at most 10 KB, with a top-level `handler(event)`. For example:

```js
function handler(event) {
  var request = event.request;
  if (request.uri.endsWith("/")) request.uri += "index.html";
  else if (!request.uri.includes(".")) request.uri += "/index.html";
  return request;
}
```

A later `tofu apply` does not replace the deployed code.

The deploy needs three actions on the function: `cloudfront:DescribeFunction`, `cloudfront:UpdateFunction` and `cloudfront:PublishFunction`, on `arn:aws:cloudfront::<account>:function/<name>-viewer-request`. `tofu/github-roles` grants them to `<name>-publish` with `viewer_request_function = true`. A role that elastane does not make needs its own grant.

### Missing pages

The bucket is private, so S3 answers 403, not 404, for a key that does not exist. The visitor sees S3's `AccessDenied` XML. The viewer-request function runs before S3, so it cannot see that a key is missing.

`error_page` makes CloudFront answer 403 and 404 with a page from the bucket:

```hcl
error_page = { path = "/404.html", status = 404 }   # a static site
error_page = { path = "/index.html", status = 200 } # a single-page app
```

Deploy the page with the site. If it is missing too, CloudFront returns its own error. CloudFront caches each 403 and 404 for 10 seconds, its default, so a page you deploy later with `aws s3 sync` shows without an invalidation. `elastane deploy` invalidates every path anyway.

`error_page` needs `lambda = false`, so the site serves only the bucket. The error responses apply to the whole distribution, so with a function they would replace the 403 and 404 bodies of `/api/*`.

## What it costs

Every resource is pay-per-request, so an idle site costs close to nothing. These are AWS list prices for us-east-1 at the time of writing. `ap-southeast-6` is usually 10–30% more. Check the [AWS pricing calculator](https://calculator.aws/) for current figures.

| Resource | Price | Free tier |
| --- | --- | --- |
| CloudFront | about $0.0075–0.012 per 10k HTTPS requests, about $0.085–0.114 per GB out | Always free: 1 TB out and 10M requests a month |
| Lambda (arm64) | $0.20 per 1M requests, about $0.0000133 per GB-second | Always free: 1M requests and 400k GB-seconds a month |
| DynamoDB on demand | about $0.625 per 1M writes, $0.125 per 1M reads, $0.25 per GB-month | Always free: 25 GB storage |
| DynamoDB PITR (point-in-time recovery) | about $0.20 per GB-month of table size | None |
| S3 | about $0.025 per GB-month, $0.0004 per 1k GETs, $0.005 per 1k PUTs | 12-month free tier for older accounts only |
| CloudWatch Logs | about $0.50–0.70 per GB ingested | Always free: 5 GB a month |
| ACM certificate, OACs, function URL, invalidations (first 1,000 paths a month) | $0 | — |

## Limits

- POST and PUT to `/api/*` need the `x-amz-content-sha256` header. So a webhook from another service cannot call `/api/*`.
- CloudFront signs each request to the function, and its signature replaces the `Authorization` header. Use a cookie or another header for the app's own auth.
- No WebSockets and no streamed responses. The function URL is `BUFFERED`.
- The function URL limits a request or a response to 6 MB.
- Each function instance is short-lived, so keep no state in memory.
- There is no support for secrets yet.
- The table has deletion protection on. To remove a site, turn it off first.

## Develop elastane

```sh
pnpm install
pnpm typecheck
docker run -d -p 8000:8000 amazon/dynamodb-local:3.3.2
ELASTANE_TEST_DYNAMODB_ENDPOINT=http://localhost:8000 pnpm test
pnpm build
scripts/tofu-check.sh   # needs tofu and node; no AWS credentials
```

Without `ELASTANE_TEST_DYNAMODB_ENDPOINT`, the DynamoDB tests run only on dynalite.
