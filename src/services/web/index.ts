import { BaseService } from "../base";
import { HyperbrowserError } from "../../client";
import { FetchParams, FetchResponse } from "../../types/web/fetch";
import { WebSearchParams, WebSearchResponse } from "../../types/web/search";
import { serializeWebOutputs } from "./outputs";
import { BatchFetchService } from "./batch-fetch";
import { WebCrawlService } from "./crawl";
import type { Credential } from "../../workload-identity";

export class WebService extends BaseService {
  public readonly batchFetch: BatchFetchService;
  public readonly crawl: WebCrawlService;

  constructor(apiKey: Credential, baseUrl: string, timeout: number) {
    super(apiKey, baseUrl, timeout);
    this.batchFetch = new BatchFetchService(apiKey, baseUrl, timeout);
    this.crawl = new WebCrawlService(apiKey, baseUrl, timeout);
  }
  /**
   * Fetch a URL and extract content
   * @param params The parameters for the fetch request
   */
  async fetch(params: FetchParams): Promise<FetchResponse> {
    try {
      return await this.request<FetchResponse>("/web/fetch", {
        method: "POST",
        body: JSON.stringify(serializeWebOutputs(params)),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError("Failed to fetch URL", undefined);
    }
  }

  /**
   * Search the web
   * @param params The parameters for the search request
   */
  async search(params: WebSearchParams): Promise<WebSearchResponse> {
    try {
      return await this.request<WebSearchResponse>("/web/search", {
        method: "POST",
        body: JSON.stringify(params),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError("Failed to search web", undefined);
    }
  }
}
