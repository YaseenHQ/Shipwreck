// ESLint flat config. `npm run lint` = tsc --noEmit && eslint .
//
// Rules are errors in the new 0.2.0 directories and warnings in legacy
// files; the integration package turns them into errors everywhere once the
// legacy code is gone.
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

/** Directories that start clean and must stay clean. */
const NEW_CODE = [
  "src/protocol/**",
  "src/engine/**",
  "src/host/**",
  "src/edits/**",
  "src/agents/**",
  "src/acp/v1/**",
  "src/acp/terminals/**",
  "src/ide/server/**",
  "src/ide/tools/**",
  "test/**",
];

const TS = ["**/*.ts", "**/*.tsx", "**/*.mts"];

/** Type-aware checks that catch real bugs: dropped promises and unhandled union members. */
const typeChecked = {
  "@typescript-eslint/no-floating-promises": "error",
  "@typescript-eslint/no-misused-promises": "error",
  "@typescript-eslint/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: true }],
};

const tsRules = Object.assign({}, ...tseslint.configs.recommended.map((c) => c.rules ?? {}), typeChecked, {
  "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
});
const hookRules = reactHooks.configs.flat["recommended-latest"].rules;

const asWarnings = (rules) =>
  Object.fromEntries(
    Object.entries(rules).map(([name, v]) => {
      const level = Array.isArray(v) ? v[0] : v;
      if (level === "off" || level === 0) return [name, v];
      return [name, Array.isArray(v) ? ["warn", ...v.slice(1)] : "warn"];
    }),
  );

/** Shared code that the webview and the engine also load must not reach VS Code or the ACP SDK. */
const bannedImports = (what) => ({
  "no-restricted-imports": [
    "error",
    {
      paths: [
        { name: "vscode", message: `${what} must not import vscode.` },
        { name: "@agentclientprotocol/sdk", message: `${what} must not depend on the ACP SDK; use src/protocol types.` },
      ],
      patterns: [{ group: ["@agentclientprotocol/sdk/*"], message: `${what} must not depend on the ACP SDK.` }],
    },
  ],
});

export default [
  {
    ignores: [
      "dist/**",
      "out/**",
      "node_modules/**",
      "preview/**",
      "media/**",
      "bench/**",
      ".audit/**",
      ".claude/**",
      ".ref/**",
      "coverage/**",
      // Legacy plain-Node checks and dev tools; retired by porting to test/.
      "scripts/**",
    ],
  },
  {
    files: ["esbuild.js", "scripts/bench.js", "scripts/legacy-tests.js", "scripts/check-size.js"],
    ...js.configs.recommended,
    languageOptions: { sourceType: "commonjs", globals: globals.node },
  },
  {
    files: TS,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: asWarnings(tsRules),
  },
  {
    files: ["webview/**/*.tsx", "webview/**/*.ts"],
    plugins: { "react-hooks": reactHooks },
    rules: asWarnings(hookRules),
  },
  {
    files: NEW_CODE.flatMap((d) => TS.map((ext) => d.replace("/**", `/${ext}`))),
    rules: tsRules,
  },
  { files: ["src/protocol/**"], rules: bannedImports("src/protocol") },
  { files: ["src/engine/**"], rules: bannedImports("src/engine") },
];
