# OpenAPI

After changing HTTP routes or schemas, compile the API and regenerate its contract with one command.

```bash
npm run openapi:generate
```

Commit the generated file alongside the API changes.

```text
packages/contracts/generated/openapi.json
```

CI compiles the API and compares its registered contract with the committed file.

```bash
npm run openapi:check
```

The artifact is the v1 HTTP contract seed for later `dajashopweb` and `RFIDDaja` client generation. Sync `schemaVersion` is versioned independently from HTTP API versioning.
