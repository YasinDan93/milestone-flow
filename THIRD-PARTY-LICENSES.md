# Third-Party Licenses

This document lists the runtime components and pinned npm packages declared in the exported `package-lock.json` for **Milestone Flow** (licensed under Apache-2.0).

All production and development dependencies use permissive open-source licenses compatible with Apache-2.0. The exported open-source package has zero native SQLite or Fastify runtime dependencies.

## Platform Runtime Components

| Component | Version / Range | License | Notes |
| --- | --- | --- | --- |
| Node.js | `>=22.18` | MIT | JavaScript runtime with built-in `node:sqlite`; see https://raw.githubusercontent.com/nodejs/node/main/LICENSE |
| Bun | `>=1.3.14` | MIT | Optional JavaScript runtime and single-file binary compiler with built-in `bun:sqlite`; see https://raw.githubusercontent.com/oven-sh/bun/main/LICENSE.md |
| SQLite | Built into Node.js (`node:sqlite`) / Bun (`bun:sqlite`) | Public Domain | Embedded transactional SQL engine |

## Production Dependencies (92 pinned packages)

| Package | Version | License |
| --- | --- | --- |
| `@hono/node-server` | `1.19.14` | MIT |
| `@modelcontextprotocol/sdk` | `1.29.0` | MIT |
| `accepts` | `2.0.0` | MIT |
| `ajv` | `8.20.0` | MIT |
| `ajv-formats` | `3.0.1` | MIT |
| `body-parser` | `2.3.0` | MIT |
| `bytes` | `3.1.2` | MIT |
| `call-bind-apply-helpers` | `1.0.2` | MIT |
| `call-bound` | `1.0.4` | MIT |
| `content-disposition` | `1.1.0` | MIT |
| `content-type` | `1.0.5` | MIT |
| `content-type` | `2.0.0` | MIT |
| `cookie` | `0.7.2` | MIT |
| `cookie-signature` | `1.2.2` | MIT |
| `cors` | `2.8.6` | MIT |
| `cross-spawn` | `7.0.6` | MIT |
| `debug` | `4.4.3` | MIT |
| `depd` | `2.0.0` | MIT |
| `dunder-proto` | `1.0.1` | MIT |
| `ee-first` | `1.1.1` | MIT |
| `encodeurl` | `2.0.0` | MIT |
| `es-define-property` | `1.0.1` | MIT |
| `es-errors` | `1.3.0` | MIT |
| `es-object-atoms` | `1.1.2` | MIT |
| `escape-html` | `1.0.3` | MIT |
| `etag` | `1.8.1` | MIT |
| `eventsource` | `3.0.7` | MIT |
| `eventsource-parser` | `3.0.8` | MIT |
| `express` | `5.2.1` | MIT |
| `express-rate-limit` | `8.5.2` | MIT |
| `fast-deep-equal` | `3.1.3` | MIT |
| `fast-uri` | `3.1.9` | BSD-3-Clause |
| `finalhandler` | `2.1.1` | MIT |
| `forwarded` | `0.2.0` | MIT |
| `fresh` | `2.0.0` | MIT |
| `function-bind` | `1.1.2` | MIT |
| `get-intrinsic` | `1.3.0` | MIT |
| `get-proto` | `1.0.1` | MIT |
| `gopd` | `1.2.0` | MIT |
| `has-symbols` | `1.1.0` | MIT |
| `hasown` | `2.0.4` | MIT |
| `hono` | `4.12.19` | MIT |
| `http-errors` | `2.0.1` | MIT |
| `iconv-lite` | `0.7.3` | MIT |
| `inherits` | `2.0.4` | ISC |
| `ip-address` | `10.2.0` | MIT |
| `ipaddr.js` | `1.9.1` | MIT |
| `is-promise` | `4.0.0` | MIT |
| `isexe` | `2.0.0` | ISC |
| `jose` | `6.2.3` | MIT |
| `json-schema-traverse` | `1.0.0` | MIT |
| `json-schema-typed` | `8.0.2` | BSD-2-Clause |
| `math-intrinsics` | `1.1.0` | MIT |
| `media-typer` | `1.1.0` | MIT |
| `merge-descriptors` | `2.0.0` | MIT |
| `mime-db` | `1.54.0` | MIT |
| `mime-types` | `3.0.2` | MIT |
| `ms` | `2.1.3` | MIT |
| `negotiator` | `1.0.0` | MIT |
| `object-assign` | `4.1.1` | MIT |
| `object-inspect` | `1.13.4` | MIT |
| `on-finished` | `2.4.1` | MIT |
| `once` | `1.4.0` | ISC |
| `parseurl` | `1.3.3` | MIT |
| `path-key` | `3.1.1` | MIT |
| `path-to-regexp` | `8.4.2` | MIT |
| `pkce-challenge` | `5.0.1` | MIT |
| `proxy-addr` | `2.0.7` | MIT |
| `qs` | `6.15.3` | BSD-3-Clause |
| `range-parser` | `1.3.0` | MIT |
| `raw-body` | `3.0.2` | MIT |
| `require-from-string` | `2.0.2` | MIT |
| `router` | `2.2.0` | MIT |
| `safer-buffer` | `2.1.2` | MIT |
| `send` | `1.2.1` | MIT |
| `serve-static` | `2.2.1` | MIT |
| `setprototypeof` | `1.2.0` | ISC |
| `shebang-command` | `2.0.0` | MIT |
| `shebang-regex` | `3.0.0` | MIT |
| `side-channel` | `1.1.1` | MIT |
| `side-channel-list` | `1.0.1` | MIT |
| `side-channel-map` | `1.0.1` | MIT |
| `side-channel-weakmap` | `1.0.2` | MIT |
| `statuses` | `2.0.2` | MIT |
| `toidentifier` | `1.0.1` | MIT |
| `type-is` | `2.1.0` | MIT |
| `unpipe` | `1.0.0` | MIT |
| `vary` | `1.1.2` | MIT |
| `which` | `2.0.2` | ISC |
| `wrappy` | `1.0.2` | ISC |
| `zod` | `4.4.3` | MIT |
| `zod-to-json-schema` | `3.25.2` | ISC |

## Development Dependencies (24 pinned packages)

| Package | Version | License |
| --- | --- | --- |
| `@types/better-sqlite3` | `7.6.13` | MIT |
| `@types/node` | `24.19.2` | MIT |
| `@typescript/typescript-aix-ppc64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-darwin-arm64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-darwin-x64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-freebsd-arm64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-freebsd-x64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-arm` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-arm64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-loong64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-mips64el` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-ppc64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-riscv64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-s390x` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-linux-x64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-netbsd-arm64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-netbsd-x64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-openbsd-arm64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-openbsd-x64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-sunos-x64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-win32-arm64` | `7.0.2` | Apache-2.0 |
| `@typescript/typescript-win32-x64` | `7.0.2` | Apache-2.0 |
| `typescript` | `7.0.2` | Apache-2.0 |
| `undici-types` | `7.24.6` | MIT |
