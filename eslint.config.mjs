import oracles from "@tanstack/eslint-plugin-oracles";
import parser from "@typescript-eslint/parser";

export default [
  {
    files: ["src/**/*.ts", "test/oracles/**/*.ts"],
    languageOptions: { parser },
  },
  oracles.configs.recommended,
  oracles.configs.production,
];
