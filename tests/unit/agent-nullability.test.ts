import { expectTypeOf, test } from "vitest";
import type {
  BrowserUseTaskData,
  BrowserUseTaskResponse,
  StartBrowserUseTaskResponse,
  ClaudeComputerUseTaskData,
  ClaudeComputerUseTaskResponse,
  StartClaudeComputerUseTaskResponse,
  CuaTaskData,
  CuaTaskResponse,
  StartCuaTaskResponse,
  GeminiComputerUseTaskData,
  GeminiComputerUseTaskResponse,
  StartGeminiComputerUseTaskResponse,
  GrokComputerUseTaskData,
  GrokComputerUseTaskResponse,
  StartGrokComputerUseTaskResponse,
  HyperAgentTaskData,
  HyperAgentTaskResponse,
  StartHyperAgentTaskResponse,
  JevComputerUseTaskData,
  JevComputerUseTaskResponse,
  StartJevComputerUseTaskResponse,
  MetaComputerUseTaskData,
  MetaComputerUseTaskResponse,
  StartMetaComputerUseTaskResponse,
} from "../../src/types";

test("agent start and get responses accept null URLs and results", () => {
  expectTypeOf<StartBrowserUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<BrowserUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<BrowserUseTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartClaudeComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<ClaudeComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<ClaudeComputerUseTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartCuaTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<CuaTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<CuaTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartGeminiComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<GeminiComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<GeminiComputerUseTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartGrokComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<GrokComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<GrokComputerUseTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartHyperAgentTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<HyperAgentTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<HyperAgentTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartJevComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<JevComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<JevComputerUseTaskData["finalResult"]>().toEqualTypeOf<string | null>();
  expectTypeOf<StartMetaComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<MetaComputerUseTaskResponse["liveUrl"]>().toEqualTypeOf<string | null>();
  expectTypeOf<MetaComputerUseTaskData["finalResult"]>().toEqualTypeOf<string | null>();
});
