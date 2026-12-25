import { FetchOutputOptions } from "../../types/web/common";
import { isZodSchema, serializeZodSchema } from "../../utils";

export const serializeWebOutputs = <T extends { outputs?: FetchOutputOptions }>(params: T): T => {
  const { outputs } = params;
  if (!outputs?.formats) return params;
  const formats = outputs.formats.map((output) =>
    output && typeof output === "object" && output.type === "json" &&
      output.schema && isZodSchema(output.schema)
      ? { ...output, schema: serializeZodSchema(output.schema) }
      : output
  );
  return { ...params, outputs: { ...outputs, formats } };
};
