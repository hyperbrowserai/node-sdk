import { describe, expect, test } from "vitest";
import { BROWSER_USE_SCHEMA } from "../../src/tools/schema";

describe("Browser Use tool schema", () => {
  test.each(["llm", "plannerLlm", "pageExtractionLlm"] as const)("%s offers models", (field) => {
    expect(BROWSER_USE_SCHEMA.properties[field].enum).toEqual(
      expect.arrayContaining([
        "gpt-6.2-sol",
        "gpt-6.1-terra",
        "gpt-6-luna",
        "gemini-3.8-flash",
        "gemini-3.5-flash-lite",
      ])
    );
  });
});
