import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "**/dist/**", "**/node_modules/**", ".soda*/**", "release/**"] },
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    // ADR-015 (docs/dev/08-decision-log.md): cloud SDKs only inside adapters (and the runtime that wires them).
    files: ["packages/core/**", "packages/service/**", "packages/scanner/**", "packages/graph/**", "apps/**"],
    // The web UI's sign-in library (@azure/msal-browser) is browser auth, not a cloud SDK.
    ignores: ["apps/web/**"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ group: ["@azure/*"], message: "Azure SDKs belong in packages/adapters (see ADR-015)." }] }],
    },
  },
);
