# qontract-server

qontract-server is a qontract (Queryable cONTRACT) component which is a collection of tools used to SREs to expose
available managed services to application developer teams.

## Overview

![qontract overview](images/qontract.png?raw=true 'Qontract overview')

This repository comprises the server component, which is a GraphQL API server implemented in Typescript with the [@apollo/server](https://www.npmjs.com/package/@apollo/server) package.

The [JSON Schema Validation](https://github.com/app-sre/qontract-validator) lives in a [separate repo](https://github.com/app-sre/qontract-validator).

The schemas which are used for validation live in [qontract-schemas](https://github.com/app-sre/qontract-schemas).

The Reconcile loop is implementation specific. Any tool that conforms with the following patterns is considered a qontract reconcile tool:

- Retrieves desired state from the GraphQL API.
- Can retrieve the current state by inspecting the service to that needs to be configured.
- Is able to reconcile the service into the desired state from the discovered current state.
- Is idempotent.
- It can run with an option that only simulates what would happen, this called a plan or a dry-run.

An example of an implementation reconcile tools can be obtained from here: [qontract-reconcile](https://github.com/app-sre/qontract-reconcile).

## Configuration parameters

This server is configured via environment variables.

- `BUNDLE_SHA_TTL`: (not required) Expiration time for bundles. Defaults to `20m`.
- `LOAD_METHOD`: (required) `fs` | `s3`. Source of the data.
- `DATAFILES_FILE`: (not required, only used if `LOAD_METHOD=fs`) Path to the bundle JSON file. Defaults to `/bundle/bundle.json`, matching the `docker-run`/`bundle` Makefile targets' mount convention.
- `DATAFILES_WAIT_TIMEOUT_SECONDS`: (not required, only used if `LOAD_METHOD=fs`) Wait up to this many seconds for `DATAFILES_FILE` to appear on disk before giving up, polling once a second. Defaults to `1`. Set to `0` to fail immediately instead if the file doesn't exist yet. Useful when the file is produced by another process/container that may not have finished writing it by the time this server starts (e.g. a sibling container sharing a volume).
- `AWS_ACCESS_KEY_ID`: (required if `LOAD_METHOD=s3`) AWS access key ID.
- `AWS_SECRET_ACCESS_KEY`: (required if `LOAD_METHOD=s3`) AWS secret access key.
- `AWS_REGION`: (required if `LOAD_METHOD=s3`) AWS region.
- `AWS_S3_BUCKET`: (required if `LOAD_METHOD=s3`) AWS s3 bucket name.
- `AWS_S3_KEY`: (required if `LOAD_METHOD=s3`) AWS s3 key name.

## Bundle Caching

This server is able to store multiple bundle versions. Each time the data is reloaded, the new bundle is exposed on its new `<sha>` on `POST /graphqlsha/<sha>`. Previous shas will continue to work until they have expired.

The shas will expire after a certain amount of time:

- When the data is loaded for the first time, the expiration time is set to 20 minutes in the future (can be overriden by the `BUNDLE_SHA_TTL` environment variable).
- Each time a sha is queried specifically the expiration is refreshed to the `BUNDLE_SHA_TTL` in the future again. This means that shas can be kept available forever by querying them before the `BUNDLE_SHA_TTL` has passed.
- The latest sha, which is the one pointed at by `POST /graphql` will never expire.
- Shas are only expired when `POST /reload` is queried.
- If `POST /reload` is called and there is no new data available, then no shas will be expired.

## API

- `POST /graphqlsha/:sha`: the request body should contain the GraphQL query. The query will be directed at the specified bundle.
- `POST /graphql`: the request body should contain the GraphQL query. The query will be directed at the latest bundle.
- `GET /graphql`: redirects to `POST /graphql`.
- `GET /sha256`: returns the sha of the latest bundle.
- `GET /git-commit-info`: returns json doc with git commit information (commit sha and timestamp)
- `GET /git-commit-info/:sha`: returns json doc with git commit information (commit sha and timestamp) for the specified bundle
- `GET /cache`: returns a json with the cache information.
- `POST /reload`: reloads data from the configured data source.
- `GET /metrics`: prometheus metrics.
- `GET /git-commit`: returns the git commit for the latest bundle. (deprecated, use git-commit-info instead)
- `GET /git-commit/:sha`: returns the git commit for the specified bundle., use git-commit-info instead
- `GET /diff/:sha/:another_sha`: return the difference between two bundles
- `GET /diff/:sha/:another_sha/:filetype/:path`: return the difference for a single `datafile` or `resourcefile`

## Bundle lifecycle and shutdown

Each retained bundle has its own Apollo server. When a historical bundle expires,
new queries for that version return 404 and do not refresh its expiration. Queries
already running keep their bundle until execution finishes, even if the client
disconnects. The Apollo server is then stopped and its bundle state removed. Idle
expired bundles are stopped during reload, while bundles with active queries retire
in the background so a slow query does not delay loading a new bundle. If stopping
an Apollo server fails, the error is logged with its stack and the bundle state is
still removed.

One process-level handler manages `SIGINT` and `SIGTERM`. It stops accepting HTTP
connections, drains requests and pending reload work, then stops all owned Apollo
servers. Shutdown has a 15-second deadline; if draining fails or times out, the
process logs the failure and exits with status 1. Individual Apollo instances do
not install their own process signal handlers.

## Metrics

This server exposes prometheus metrics under `/metrics`.

It includes some custom metrics:

- `qontract_server_reloads_total`: Number of reloads for qontract server.
- `qontract_server_datafiles`: Number of datafiles for a specific schema.
- `qontract_server_bundle_object_shas`: Number of shas cached by the application in the bundle object.
- `qontract_server_bundle_cache_object_shas`: Number of shas cached by the application in the bundleCache object.

In addition, it also contains the metrics exposed by the [express prometheus bundle](https://github.com/jochen-schweizer/express-prom-bundle). Note that the `/graphqlsha/<sha>` path has been normalized to avoid cardinality explosion.

### GraphQL operation and phase timing

The following always-on histograms share the existing `/metrics` endpoint:

| Metric                                                 | Labels                               | Timing boundary                                                                           |
| ------------------------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `qontract_server_graphql_operation_duration_seconds`   | `operation`, `root_field`, `outcome` | Apollo request start through response post-processing; `outcome` is `success` or `error`. |
| `qontract_server_graphql_execution_duration_seconds`   | `operation`, `root_field`            | GraphQL execution start to execution end, including failed executions.                    |
| `qontract_server_graphql_postprocess_duration_seconds` | `operation`                          | The `excludeEmptyObjectInArray` transformation, when response data exists.                |

These measure elapsed seconds, not CPU time. Total Apollo processing excludes socket
completion, network transit and requests answered by a proxy cache. Requests rejected
before Apollo's request lifecycle starts are covered by existing HTTP metrics instead.
Parse/validation failures are recorded as `operation="invalid",root_field="none"` and
do not create execution observations. Phase percentiles cannot be subtracted or added.

Operation names come from the selected GraphQL operation, including requests served
from Apollo's document cache. `GRAPHQL_METRICS_OPERATIONS` is a comma-separated
allowlist, read when each bundle's Apollo server is built. The default is
`Rolebindings,Users,Namespaces`; an empty value groups every named operation as
`other`. Names must match GraphQL name syntax and be at most 128 characters. Invalid
entries are ignored, and only the first 50 valid entries are considered. Anonymous
operations use `anonymous`; unlisted names use `other`. Keep this configuration
consistent across pods and bundle reloads when comparing results.

`root_field` uses validated schema field names rather than client aliases. Root
fragments are expanded; nested fields are not visited. Multiple distinct roots use
`multiple`, with a single observation for the whole operation. This describes the
query shape, including conditionally skipped selections, not per-field execution.
Query text, variables, bundle SHAs and file paths are not metric labels.

All three histograms use finite buckets at 0.1, 0.5, 1, 2.5, 5, 10, 25, 50, 100,
250 and 500 milliseconds, and 1, 2.5, 5 and 10 seconds. Prometheus derives approximate
percentiles from these buckets. For example, successful Apollo processing p95:

```promql
histogram_quantile(0.95,
  sum by (le, operation, root_field) (
    rate(qontract_server_graphql_operation_duration_seconds_bucket{outcome="success"}[15m])
  )
)
```

The bundled Grafana dashboard adds p50/p95/p99 panels for each phase. Check request
counts alongside tail latency, especially for infrequent operations. Each observed
label combination creates 18 time series per histogram (15 finite buckets, `+Inf`,
count and sum), so keep the operation allowlist small.

Event-loop delay already comes from prom-client's default metrics, including
`qontract_server_nodejs_eventloop_lag_p99_seconds`. The dashboard shows this per pod;
it is a percentile of samples since the preceding collection, not a fleet-wide
percentile. No additional event-loop monitor or per-resolver hooks are installed.

CI servers require a scrape/export step before teardown to retain these measurements.
Server metrics do not measure reconciler-local comparison work or entire pipeline
duration. Diff caching and reload phase instrumentation are separate follow-ups.

## Development Environment

### Prerequisites

This project requires Node.js >= 24. The exact version is pinned in `.tool-versions`. If you use [mise](https://mise.jdx.dev/) or [asdf](https://asdf-vm.com/), run:

```sh
mise install
# or
asdf install
```

### Installing dependencies

To install this project's dependencies to a local `node_modules` directory:

```sh
npm ci
```

To run a process that watches for edits and rebuilds JavaScript from TypeScript:

```sh
npm run watch
```

Or alternatively, you can run the TypeScript compilation once:

```sh
npm run build
```

### Creating and validating the bundle

The data files bundle is required to start the server. Once you're in the `qontract-server` directory, run:

```sh
make bundle
```

This requires Docker or Podman to be running on the host (auto-detected).

Optionally, if you want to specify the path for the app-interface repo or qontract-schemas repo on your local filesystem, you can use the parameter:

- `APP_INTERFACE_PATH` - (optional) path to a local app-interface repo (Default: `$PWD/../../service/app-interface`).
- `SCHEMAS_PATH` - (optional) path to a local qontract-schemas repo (Default: `$PWD/../qontract-schemas`)

Example: To generate the bundle with a specific app-interface path:

```sh
make bundle APP_INTERFACE_PATH=/home/myuser/app-interface/
```

### Running the Qontract GraphQL server

Build the TypeScript sources first if you haven't already:

```sh
npm run build
```

Then start the server. The quickest way is with inline environment variables:

```sh
LOAD_METHOD=fs DATAFILES_FILE=./bundle/bundle.json npm run server
```

Or use `make run` as a shortcut (uses the bundle from `./bundle/bundle.json`):

```sh
make run
```

Alternatively, copy and customize the `.env` file and then run the server:

```sh
cp .env.example .env
# edit .env to set LOAD_METHOD=fs and DATAFILES_FILE=./bundle/bundle.json
npm run server
```

The server listens on port `4000`. To verify it is running:

```sh
curl http://localhost:4000/sha256
```

To run a GraphQL query:

```sh
curl -X POST http://localhost:4000/graphql \
  -H 'Content-Type: application/json' \
  -d '{"query":"{ clusters_v1 { name serverUrl } }"}'
```

### Preload bundles

Especially during PR checks, a `qontract-server` with multiple bundles preloaded simplifies test infra setup. For this the env variable `INIT_BUNDLES` to specify a comma separated list of bundle references of the following form

- fs://path/to/bundle
- s3://bundle-key

The s3 flavour relies on the `AWS_*` env variables to specify the bucket and configure authentication. the specified `bundle-key` is used as `AWS_S3_KEY`.

The bundles listed in `INIT_BUNDLES` are added to the `qontract-server` in the order they are specified. This means that the bundle listed last is also the one returned by the `/sha256` endpoint.

## Style

Code style is enforced by [ESLint] (logic/correctness) and [Prettier] (formatting).

[ESLint]: https://eslint.org
[Prettier]: https://prettier.io

```sh
npm run format-check   # check formatting
npm run lint           # check logic/correctness
npm run format         # auto-fix formatting
npm run lint-fix       # auto-fix lint issues
```

Both checks run automatically in CI via the `test` stage of the Dockerfile.

## GQL query filtering

While GQL does not define how filtering should work, it provides room for arguments to passed into queries. `qontract-server` offers a generic `filter` argument, that can be used to filter the resultset of a query.

```gql
query MyQuery($filter: JSON) {
    clusters: clusters_v1(filter: $filter) {
        ...
    }
}
```

The filter argument is a JSON document that can have the following content.

### Field equality predicate

To filter on an fields value, use the following filter object syntax

```json
"filter": {
    "my_field": "my_value"
}
```

This way only resources with such a field and value are returned by the query.

Also works for null.

```json
"filter": {
    "my_field": null
}
```

### Field not-equal predicate

To check if a property value is not equal to a certain value, use the `ne` filter predicate

```json
"filter": {
    "my_field": {
        "ne": "my_value"
    }
}
```

This also works to check for missing values or references.

```json
"filter": {
    "my_field": {
        "ne": null
    }
}
```

### List contains predicate

Field values can be also compared towards a list of acceptable values.

```json
"filter": {
    "my_field": {
        "in": ["a", "b", "c"]
    }
}
```

This way only resources are returned where the respective field is a or b or c.

### Nested predicates

Filtering is also supported on nested structures of a resource.

```json
"filter": {
    "nested_resources": {
        "filter": {
            "nested_field": "nested_value"
        }
    }
}
```

Note this feature currently only support non array fields,
the behaviour of filter list fields is undefined.
