// ESLint flat config. `npm run lint` = tsc --noEmit && eslint .
//
// Every rule is an error everywhere.
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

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
/** The plugin ships some rules as warnings; here every enabled rule is an error. */
const asErrors = (rules) =>
  Object.fromEntries(
    Object.entries(rules).map(([name, v]) => {
      const level = Array.isArray(v) ? v[0] : v;
      if (level === "off" || level === 0) return [name, v];
      return [name, Array.isArray(v) ? ["error", ...v.slice(1)] : "error"];
    }),
  );
const hookRules = asErrors(reactHooks.configs.flat["recommended-latest"].rules);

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
      "media/**",
      "bench/**",
      ".audit/**",
      ".claude/**",
      ".ref/**",
      "coverage/**",
      ".vscode-test/**",
      // Plain-Node bench and build helpers.
      "scripts/**",
    ],
  },
  {
    files: ["esbuild.js"],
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
    rules: tsRules,
  },
  {
    files: ["webview/**/*.tsx", "webview/**/*.ts"],
    plugins: { "react-hooks": reactHooks },
    rules: hookRules,
  },
  { files: ["src/protocol/**"], rules: bannedImports("src/protocol") },
  { files: ["src/engine/**"], rules: bannedImports("src/engine") },
];
