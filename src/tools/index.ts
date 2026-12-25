import {
  SCRAPE_TOOL_OPENAI,
  CRAWL_TOOL_OPENAI,
  EXTRACT_TOOL_OPENAI,
  BROWSER_USE_TOOL_OPENAI,
  SCREENSHOT_TOOL_OPENAI,
  OPENAI_CUA_TOOL_OPENAI,
  CLAUDE_COMPUTER_USE_TOOL_OPENAI,
  FILL_CREDENTIAL_TOOL_OPENAI,
  PLAYWRIGHT_EXECUTE_TOOL_OPENAI,
} from "./openai";
import {
  SCRAPE_TOOL_ANTHROPIC,
  CRAWL_TOOL_ANTHROPIC,
  EXTRACT_TOOL_ANTHROPIC,
  BROWSER_USE_TOOL_ANTHROPIC,
  SCREENSHOT_TOOL_ANTHROPIC,
  CLAUDE_COMPUTER_USE_TOOL_ANTHROPIC,
  OPENAI_CUA_TOOL_ANTHROPIC,
  FILL_CREDENTIAL_TOOL_ANTHROPIC,
  PLAYWRIGHT_EXECUTE_TOOL_ANTHROPIC,
} from "./anthropic";
import { FILL_CREDENTIAL_TOOL_GEMINI } from "./gemini";
import { HyperbrowserClient, HyperbrowserError } from "../client";
import {
  StartScrapeJobParams,
  StartCrawlJobParams,
  StartBrowserUseTaskParams,
  StartCuaTaskParams,
  StartClaudeComputerUseTaskParams,
} from "../types";
import { StartExtractJobParams } from "../types/extract";
import { FillCredentialParams } from "../types/credential";
import { isPlainObject } from "../secrets-envelope";

export { FILL_CREDENTIAL_DESCRIPTION, FILL_CREDENTIAL_SCHEMA } from "./schema";
export { FILL_CREDENTIAL_TOOL_OPENAI } from "./openai";
export { FILL_CREDENTIAL_TOOL_ANTHROPIC } from "./anthropic";
export * from "./gemini";

/** An API or validation error as JSON text, so the model can react to it. */
const errorText = (error: HyperbrowserError): string =>
  JSON.stringify({
    error: {
      code: error.code ?? null,
      message: error.message.replace(/^\[Hyperbrowser\]: /, ""),
      retryable: error.retryable,
      // details is the error body; the model gets the server's own details.
      details: isPlainObject(error.details) ? (error.details.details ?? null) : null,
    },
  });

/** What the model passes to `playwright_execute`. */
export interface PlaywrightExecuteToolParams {
  code: string;
  timeout_seconds?: number | null;
}

/** What the model passes to `fill_credential`. Unused options are null. */
export interface CredentialFillToolParams {
  credential?: string | null;
  vault?: string | null;
  fields: { selector: string; field?: string | null }[];
  page_id?: string | null;
  page_url?: string | null;
  frame_url?: string | null;
}

export class WebsiteScrapeTool {
  static openaiToolDefinition = SCRAPE_TOOL_OPENAI;
  static anthropicToolDefinition = SCRAPE_TOOL_ANTHROPIC;

  static async runnable(hb: HyperbrowserClient, params: StartScrapeJobParams): Promise<string> {
    const resp = await hb.scrape.startAndWait(params);
    return resp.data?.markdown || "";
  }
}

export class WebsiteScreenshotTool {
  static openaiToolDefinition = SCREENSHOT_TOOL_OPENAI;
  static anthropicToolDefinition = SCREENSHOT_TOOL_ANTHROPIC;

  static async runnable(hb: HyperbrowserClient, params: StartScrapeJobParams): Promise<string> {
    const resp = await hb.scrape.startAndWait(params);
    return resp.data?.screenshot || "";
  }
}

export class WebsiteCrawlTool {
  static openaiToolDefinition = CRAWL_TOOL_OPENAI;
  static anthropicToolDefinition = CRAWL_TOOL_ANTHROPIC;

  static async runnable(hb: HyperbrowserClient, params: StartCrawlJobParams): Promise<string> {
    const resp = await hb.crawl.startAndWait(params);
    let markdown = "";

    if (resp.data) {
      for (const page of resp.data) {
        if (page.markdown) {
          markdown += `\n${"-".repeat(50)}\nUrl: ${page.url}\nMarkdown:\n${page.markdown}\n`;
        }
      }
    }
    return markdown;
  }
}

export type WebsiteExtractToolParams = Omit<StartExtractJobParams, "schema"> & {
  schema?: StartExtractJobParams["schema"] | string;
};

export class WebsiteExtractTool {
  static openaiToolDefinition = EXTRACT_TOOL_OPENAI;
  static anthropicToolDefinition = EXTRACT_TOOL_ANTHROPIC;

  static async runnable(hb: HyperbrowserClient, params: WebsiteExtractToolParams): Promise<string> {
    const requestParams: StartExtractJobParams =
      typeof params.schema === "string"
        ? { ...params, schema: params.schema ? JSON.parse(params.schema) : undefined }
        : { ...params, schema: params.schema };
    const resp = await hb.extract.startAndWait(requestParams);
    return resp.data ? JSON.stringify(resp.data) : "";
  }
}

export class BrowserUseTool {
  static openaiToolDefinition = BROWSER_USE_TOOL_OPENAI;
  static anthropicToolDefinition = BROWSER_USE_TOOL_ANTHROPIC;

  static async runnable(
    hb: HyperbrowserClient,
    params: StartBrowserUseTaskParams
  ): Promise<string> {
    const resp = await hb.agents.browserUse.startAndWait(params);
    return resp.data?.finalResult || resp.error || "";
  }
}

export class ClaudeComputerUseTool {
  static openaiToolDefinition = CLAUDE_COMPUTER_USE_TOOL_OPENAI;
  static anthropicToolDefinition = CLAUDE_COMPUTER_USE_TOOL_ANTHROPIC;

  static async runnable(
    hb: HyperbrowserClient,
    params: StartClaudeComputerUseTaskParams
  ): Promise<string> {
    const resp = await hb.agents.claudeComputerUse.startAndWait(params);
    return resp.data?.finalResult || resp.error || "";
  }
}

export class OpenAICuaTool {
  static openaiToolDefinition = OPENAI_CUA_TOOL_OPENAI;
  static anthropicToolDefinition = OPENAI_CUA_TOOL_ANTHROPIC;

  static async runnable(hb: HyperbrowserClient, params: StartCuaTaskParams): Promise<string> {
    const resp = await hb.agents.cua.startAndWait(params);
    return resp.data?.finalResult || resp.error || "";
  }
}

/**
 * Lets a model fill a secret, or a vault's entries, attached to a browser
 * session. The application binds the session; the model chooses only names,
 * selectors and which tab, and never sees values.
 *
 * It deliberately has no `onePassword`: a 1Password fill names its own
 * allowed origins, and a model choosing them would defeat the origin check.
 * Applications call `sessions.credentials.fill` directly for 1Password.
 */
export class CredentialFillTool {
  static openaiToolDefinition = FILL_CREDENTIAL_TOOL_OPENAI;
  static anthropicToolDefinition = FILL_CREDENTIAL_TOOL_ANTHROPIC;
  static geminiToolDefinition = FILL_CREDENTIAL_TOOL_GEMINI;

  /**
   * Run a `fill_credential` call in `sessionId` and return the result as JSON
   * text for the model. API and validation errors come back as
   * `{"error": {"code", "message", "retryable", "details"}}` rather than
   * being thrown, so the model can react to them.
   */
  static async runnable(
    hb: HyperbrowserClient,
    sessionId: string,
    params: CredentialFillToolParams
  ): Promise<string> {
    try {
      // Model output is checked by fill; only the known keys are passed on.
      // Null (strict mode's "not given") and "" (what Gemini tends to send
      // for unused strings) are left out.
      const input: Partial<CredentialFillToolParams> = isPlainObject(params) ? params : {};
      const given = <T>(value: T | null | undefined): T | undefined =>
        value === null || value === "" ? undefined : value;
      const request: FillCredentialParams = {
        credential: given(input.credential),
        vault: given(input.vault),
        fields: (Array.isArray(input.fields)
          ? input.fields.map((entry) =>
              isPlainObject(entry) ? { selector: entry.selector, field: given(entry.field) } : entry
            )
          : input.fields) as FillCredentialParams["fields"],
        pageId: given(input.page_id),
        pageUrl: given(input.page_url),
        frameUrl: given(input.frame_url),
      };
      return JSON.stringify(await hb.sessions.credentials.fill(sessionId, request));
    } catch (error) {
      if (!(error instanceof HyperbrowserError)) {
        throw error;
      }
      return errorText(error);
    }
  }
}

/** Lets a model run Playwright code in a browser session. Not generally available yet. */
export class PlaywrightExecuteTool {
  static openaiToolDefinition = PLAYWRIGHT_EXECUTE_TOOL_OPENAI;
  static anthropicToolDefinition = PLAYWRIGHT_EXECUTE_TOOL_ANTHROPIC;

  /**
   * Run a `playwright_execute` call in `sessionId` and return the result as
   * JSON text for the model. API errors, and arguments the model got wrong,
   * come back as `{"error": {"code", "message", "retryable", "details"}}`.
   */
  static async runnable(
    hb: HyperbrowserClient,
    sessionId: string,
    params: PlaywrightExecuteToolParams
  ): Promise<string> {
    try {
      const { code, timeout_seconds: timeoutSeconds, ...others } = params;
      // `executor` too: the application picks one, not the model.
      const unknown = Object.entries(others).filter(([, value]) => value != null);
      if (unknown.length > 0) {
        throw new TypeError(
          `not an argument of this tool: ${unknown.map(([key]) => key).join(", ")}`
        );
      }
      return JSON.stringify(
        await hb.sessions.playwright.execute(sessionId, {
          code,
          ...(timeoutSeconds == null ? {} : { timeoutSeconds }),
        })
      );
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        return errorText(error);
      }
      if (error instanceof TypeError || error instanceof RangeError) {
        return JSON.stringify({
          error: {
            code: "invalid_request",
            message: error.message,
            retryable: false,
            details: null,
          },
        });
      }
      throw error;
    }
  }
}
