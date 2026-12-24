# Contributing

You need Node.js 26 or later.

```sh
npm install
npm run typecheck
npm run validate-plugins
npm run dev
```

- New engines, tools, providers and skills belong in a plugin. See the [plugin SDK](docs/plugin-sdk.md).
- Never claim a capability that an engine integration does not have. Declare the limit instead.
- New dependencies need a permissive license and an entry in [docs/dependencies.md](docs/dependencies.md).
- Contributions are licensed under [Apache-2.0](LICENSE).
