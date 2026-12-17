import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Every model call goes through the AI Gateway with ids from lib/models.
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@ai-sdk/(?!gateway$|react$)",
              message: "Use a gateway model id from lib/models (resolveModel), not a provider SDK.",
            },
            { regex: "^(openai|@anthropic-ai/sdk|@google/genai|@google/generative-ai)$", message: "Use the AI Gateway via lib/models." },
          ],
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Agent worktrees are separate checkouts.
    ".claude/**",
  ]),
]);

export default eslintConfig;
