# Designing an app's data in DynamoDB

This guide is for a developer who knows relational databases and is new to DynamoDB. It uses one example app throughout: users, content pages and comments on the pages. The README's [The table](../README.md#the-table) section covers how elastane sets up the table. This guide covers what to put in it.

## The table is your database

Think of the DynamoDB table as a whole relational database, not as one table in it. Settings that a relational database applies to the whole database apply here to the whole table: backups and point-in-time restore, streams, the TTL attribute, encryption and IAM. Inside the table, item types play the part that tables play in SQL:

| Relational | DynamoDB |
| --- | --- |
| Database or schema | The table |
| Table | An item type, marked by a key prefix such as `USER#` and a `type` attribute |
| Row | An item, at most 400 KB |
| Foreign key and JOIN | An item collection: child items share the parent's `pk`, so one Query returns them together |
| Secondary index | A global secondary index (GSI): a copy of the items under other keys, always eventually consistent |
| UNIQUE constraint | A marker item whose key is the unique value |
| `WHERE` on any column | Nothing. A Query needs an exact partition key. Anything else is a Scan of the whole table |

So an app has one table, and its users, pages and comments all live in it. Give an app a second table only when one of the whole-table settings has to differ: other retention, other backups, its own stream consumer. Splitting tables by entity type brings back relational habits without bringing back SQL.

## Start from the questions, not the entities

In SQL you normalise first and write the queries later. In DynamoDB you list the queries first, because each one needs a key or an index made for it. Write the list down next to the code and keep it current:

1. Get a user by id. Look up a user by email at login.
2. Get a page by slug.
3. Get a page with its comments, oldest or newest first, a page of results at a time.
4. List one user's pages, and one user's comments.
5. List the published pages, newest first.
6. Add a comment, and keep the page's comment count.

Each question should be one GetItem or one Query. A question that needs a Scan, or a filter that throws most items away, is a question the keys do not answer yet.

## A layout for users, pages and comments

The table's keys are `pk` and `sk`, both strings. Prefix each key with its item type.

| Item | `pk` | `sk` | Other attributes |
| --- | --- | --- | --- |
| User | `USER#<userId>` | `PROFILE` | `email`, `displayName`, `version` |
| Email marker | `EMAIL#<lowercased email>` | `EMAIL` | `userId` |
| Page | `PAGE#<pageId>` | `#META` | `title`, `slug`, `status`, `version`, `authorId`, `authorSort`, and `published` and `publishedAt` once published |
| Page body | `PAGE#<pageId>` | `#BODY` | `body` |
| Page counts | `PAGE#<pageId>` | `#STATS` | `commentCount` |
| Slug marker | `SLUG#<slug>` | `SLUG` | `pageId` |
| Comment | `PAGE#<pageId>` | `COMMENT#<ulid>` | `body`, `authorName`, `authorId`, `authorSort` |

Two indexes:

```hcl
dynamodb_indexes = [
  { name = "byAuthor", hash_key = "authorId", range_key = "authorSort" },
  { name = "published", hash_key = "published", range_key = "publishedAt" },
]
```

- **`byAuthor`:** `authorSort` is `PAGE#<createdAt>` on a page and `COMMENT#<createdAt>` on a comment. So `begins_with(authorSort, "PAGE#")` gives a user's pages and `"COMMENT#"` their comments.
- **`published`:** only a published page has `published` (always `"yes"`) and `publishedAt`. An item without an index's key attributes stays out of that index, so the index holds only published pages. This is a sparse index. Remove both attributes to unpublish the page.

How each question is answered:

| Question | Call |
| --- | --- |
| User by id | GetItem `USER#u` / `PROFILE` |
| User by email | GetItem `EMAIL#e` / `EMAIL` with `ConsistentRead`, then GetItem on the user |
| Page by slug | GetItem `SLUG#s` / `SLUG`, then GetItem `PAGE#p` / `#META` |
| Page with oldest comments | Query `pk = PAGE#p`. The `#` items sort before `COMMENT#` ones |
| Page with newest comments | GetItem `#META`, and at the same time Query `pk = PAGE#p AND begins_with(sk, "COMMENT#")` with `ScanIndexForward: false` |
| A user's pages | Query `byAuthor`: `authorId = u AND begins_with(authorSort, "PAGE#")` |
| Published pages | Query `published`: `published = "yes"`, `ScanIndexForward: false` |

Some rules behind the layout:

- **Keep big and busy attributes off indexed items.** elastane's indexes copy every attribute, and a write costs per KB of the whole item. Each write to an item in an index is a write to that index too. The page body and the comment count live on their own items, which no index holds. An edit to the body or a new comment then rewrites no index.
- **Use sortable ids.** A ULID in a sort key sorts by time and does not collide, as two equal timestamps can.
- **Build keys in one place.** Put a `type` attribute on every item, and make the keys in one module, or with a library such as [ElectroDB](https://electrodb.dev) or [DynamoDB Toolbox](https://www.dynamodbtoolbox.com).
- **Never let a list grow inside an item.** Each comment is its own item, because an item holds at most 400 KB. A very large page body goes to S3, with its key in the item.

## Things SQL gave you, and how to build them

**Unique values.** Sign up with one `TransactWriteItems`: a Put of the user and a Put of the `EMAIL#` marker, each with `ConditionExpression: "attribute_not_exists(pk)"`. If the email is taken, the whole transaction fails with `TransactionCanceledException`. To change an email, use one transaction to update the user, delete the old marker and put the new one. An index on `email` cannot do this: an index neither enforces uniqueness nor allows a consistent read.

**References.** Nothing checks that a comment's page exists. Add a `ConditionCheck` on the page's `#META` item to the comment's transaction. A copied value such as `authorName` goes stale when the user renames. Either accept that, or update the copies afterwards.

**Counts.** DynamoDB has no `COUNT(*)`. Keep the count yourself: in one transaction, Put the comment with `attribute_not_exists(pk)` and `ADD commentCount :one` on `#STATS`. A retried request then fails its condition instead of counting twice. A bare `ADD` outside a transaction counts twice when Lambda retries.

**Paging.** A Query returns at most 1 MB, or `Limit` items, and a `LastEvaluatedKey` when there is more. Pass it back as `ExclusiveStartKey`. There is no offset and no total, so design the UI as "load more", and show totals from a kept count. Encode the cursor (base64 JSON is enough) rather than show the raw key. `Limit` counts items before a filter, so a filtered page can be empty while more remain.

**Concurrent edits.** Give each item a `version` number. An update sets `version = version + 1` with `ConditionExpression: "version = :expected"`. When the condition fails, someone else saved first: answer 409.

**Delete with children.** Deleting a page means Query its items, then delete them up to 25 at a time with `BatchWriteItem`. For a large page, mark it deleted and clean up later.

**Consistency.** A GetItem or Query on the table can pass `ConsistentRead: true` and sees every earlier write. A read from an index never can, and lags the table by a fraction of a second. Comments are in the page's collection, so "post a comment, then reload" can read consistently. A user's new page can briefly be missing from `byAuthor`, so after a create, go to the page itself. Logins and uniqueness checks always read the table, never an index.

## Mistakes that come from SQL habits

- **A filter is not a `WHERE`.** DynamoDB reads, and bills for, every item that matches the key condition, then filters. A filter that drops most items means the keys are wrong.
- **Scan is not for requests.** A Scan reads the whole table, every item type. It is for scripts and exports. PartiQL looks like SQL, but a `WHERE` without the partition key is a Scan too.
- **An index has no fresh reads.** It is eventually consistent; see above.
- **Each index costs writes.** An item in three indexes costs four writes per change.
- **One partition key for everything is a bottleneck.** One key value takes at most 1,000 writes a second. A small app never gets near that, but `published = "yes"` would, at scale. Then split it by month: `published = "2026-11"`.

## Changing the design later

- **Adding an attribute** is free. Old items just lack it, so code must handle its absence.
- **Adding an index** is online, and DynamoDB fills it from the existing items. Add one index per `tofu apply`. An item whose key attribute has the wrong type is left out of the index, and no error says so.
- **Changing a key** means a new item and deleting the old one. Keep a `schemaVersion` on items: upgrade an item when it is read, then run a script that scans and upgrades the rest.

Since November 2025, DynamoDB can key an index on several attributes, which makes many key-reshaping migrations unnecessary. `dynamodb_indexes` does not support that yet.

## Running it

- **Backups.** `tofu/site` turns on point-in-time recovery and deletion protection. A restore always makes a new table: it cannot overwrite the old one. To undo a bad change, restore to a new table, then copy the items you need back, or point the app at the new table.
- **TTL.** `tofu/site` sets `ttl` as the TTL attribute: epoch seconds, a Number. DynamoDB deletes an expired item within days, not at once, and dynalite never does, so filter on `ttl` when you read. It suits sessions, sign-in tokens and idempotency records.
- **Ad-hoc questions.** To answer "how many users signed up last week", scan from a script while the table is small. Later, export the table to S3, which needs point-in-time recovery, and query it with Athena in SQL.
- **Cost.** About $0.125 per million reads and $0.625 per million writes, with the first 25 GB stored free (us-east-1, 2026). A small app costs cents a month. The cost to watch is engineering time when a new question needs a new index.

## When to use something else

DynamoDB suits this example well: no idle cost, no connections to pool, no VPC. It gets hard when the app needs:

- full-text search;
- admin reports and filters that combine freely;
- rankings such as "most commented this week";
- many many-to-many relationships;
- requirements that change every week.

In SQL each is a new query. In DynamoDB each is a new index, a kept aggregate, a backfill or another service. If several of them are likely soon, a serverless SQL database such as Aurora DSQL or Neon costs a few dollars a month more and fits better. Keep data access behind a small module of named functions (`getPageWithComments`, `addComment`), so that a move is a rewrite of that module, not of the app.

## Further reading

- [AWS: Data modeling foundations](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/data-modeling-foundations.html), on one table or several.
- [AWS: Single-table vs. multi-table design](https://aws.amazon.com/blogs/database/single-table-vs-multi-table-design-in-amazon-dynamodb/), by Alex DeBrie.
- [Alex DeBrie: Modeling one-to-many relationships](https://www.alexdebrie.com/posts/dynamodb-one-to-many/) and [DynamoDB transactions](https://www.alexdebrie.com/posts/dynamodb-transactions/).
- [Alex DeBrie: Filter expressions](https://www.alexdebrie.com/posts/dynamodb-filter-expressions/).
- [Pete Naylor: Single-table design, the reality](https://gomomento.com/blog/single-table-design-for-dynamodb-the-reality).
