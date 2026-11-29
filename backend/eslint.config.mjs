// ESLint is scoped to the Team Voice module, its scripts and tests. The rest of the backend
// predates linting and is intentionally left untouched (see docs/teamvoice/PLAN.md).
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    files: ["src/teamvoice/**/*.ts", "tests/teamvoice/**/*.ts", "scripts/teamvoice*.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: { ecmaVersion: 2022, sourceType: "module" },
    rules: {
      // Raw SQL rows are untyped at the pg boundary.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-console": ["error", { allow: ["error", "log"] }],
      "no-warning-comments": ["error", { terms: ["todo", "fixme", "xxx"], location: "anywhere" }],
    },
  },
  { ignores: ["dist/**", "node_modules/**"] }
);
