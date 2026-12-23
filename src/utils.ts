import { toJSONSchema, z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const isZodSchema = (schema: z.ZodSchema | object): schema is z.ZodType => {
  return (
    schema &&
    typeof schema === "object" &&
    "_def" in schema &&
    "parse" in schema &&
    typeof schema.parse === "function"
  );
};

export const serializeZodSchema = (schema: z.ZodType): object => {
  try {
    return toJSONSchema(schema);
  } catch {
    return zodToJsonSchema(schema as unknown as Parameters<typeof zodToJsonSchema>[0]);
  }
};
