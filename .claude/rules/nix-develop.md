# Node directly, the dev shell for everything else

The system `node` (v26) runs `.ts` files directly, because it strips types natively.
Run `node`, `npm` and `npx` without a wrapper:

```bash
node src/cli.ts ...
npm test
npm install
```

The project's other tools come from the flake dev shell (`flake.nix`, `devShells.default`).
Run those through `nix develop -c`:

```bash
nix develop -c npm run typecheck   # tsc -p . (tsconfig.json sets noEmit)
```

When a command needs a tool that is not on the PATH, add it to `packages` in
`flake.nix` instead of installing it globally or through npm.
