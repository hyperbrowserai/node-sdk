export interface HyperbrowserConfig {
  apiKey?: string;
  /**
   * Signs in with your platform's identity token instead of an API key. Defaults
   * to HYPERBROWSER_WORKLOAD_IDENTITY_RULE_ID when no API key is set.
   */
  workloadIdentityRuleId?: string;
  /**
   * Returns an identity token for the audience https://api.hyperbrowser.ai. Not
   * needed on GitHub Actions or with HYPERBROWSER_IDENTITY_TOKEN_FILE.
   */
  getIdentityToken?: () => string | Promise<string>;
  baseUrl?: string;
  timeout?: number;
  runtimeProxyOverride?: string;
}
