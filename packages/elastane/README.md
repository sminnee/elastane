# elastane

Puts a Hono + Vite site on AWS: CloudFront, S3, a Lambda function and DynamoDB, which cost close to nothing when idle.

- `localDynamoDB()`: for dev and tests. Starts [dynalite](https://github.com/architect/dynalite), a local DynamoDB, makes the `tofu/site` table, and points the AWS SDK at it. The app's own `new DynamoDBClient({})` then reaches it, and in AWS the same code reaches the real table.
- `local(app.fetch)`: makes the dev server refuse what CloudFront refuses.
- `fetch` from `elastane/client`: the browser's `fetch`, with the body hash that CloudFront needs.
- `elastane deploy --api <entry> --static <dir> --viewer-request <file.js>`: updates the function, syncs the bucket, publishes the viewer-request CloudFront Function and invalidates the distribution. Give at least one flag.

The OpenTofu module `tofu/site` makes the AWS resources. See the [repo README](https://github.com/sminnee/elastane#readme) for the setup.

elastane is below 1.0, so any release can break. Use the same version as the `ref` of your module source.
