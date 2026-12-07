import { HyperbrowserConfig } from "./types/config";
import { SessionsService } from "./services/sessions";
import { ScrapeService } from "./services/scrape";
import { CrawlService } from "./services/crawl";
import { ProfilesService } from "./services/profiles";
import { ExtensionService } from "./services/extensions";
import { ExtractService } from "./services/extract";
import { BrowserUseService } from "./services/agents/browser-use";
import { CuaService } from "./services/agents/cua";
import { ClaudeComputerUseService } from "./services/agents/claude-computer-use";
import { HyperAgentService } from "./services/agents/hyper-agent";
import { TeamService } from "./services/team";
import { ComputerActionService } from "./services/computer-action";
import { GeminiComputerUseService } from "./services/agents/gemini-computer-use";
import { GrokComputerUseService } from "./services/agents/grok-computer-use";
import { MetaComputerUseService } from "./services/agents/meta-computer-use";
import { JevComputerUseService } from "./services/agents/jev-computer-use";
import { WebService } from "./services/web";
import { SandboxesService } from "./services/sandboxes";
import { VolumesService } from "./services/volumes";
import { SecretsService } from "./services/secrets";
import { VaultsService } from "./services/vaults";
import { createClientNetworkRuntime } from "./tls";

import { HyperbrowserError } from "./error";
export { HyperbrowserError } from "./error";
export type { HyperbrowserErrorOptions, HyperbrowserService } from "./error";

export class HyperbrowserClient {
  public readonly sessions: SessionsService;
  public readonly scrape: ScrapeService;
  public readonly crawl: CrawlService;
  public readonly extract: ExtractService;
  public readonly profiles: ProfilesService;
  public readonly extensions: ExtensionService;
  public readonly web: WebService;
  public readonly agents: {
    browserUse: BrowserUseService;
    claudeComputerUse: ClaudeComputerUseService;
    cua: CuaService;
    hyperAgent: HyperAgentService;
    geminiComputerUse: GeminiComputerUseService;
    grokComputerUse: GrokComputerUseService;
    metaComputerUse: MetaComputerUseService;
    jevComputerUse: JevComputerUseService;
  };
  public readonly team: TeamService;
  public readonly computerAction: ComputerActionService;
  public readonly sandboxes: SandboxesService;
  public readonly volumes: VolumesService;
  public readonly secrets: SecretsService;
  public readonly vaults: VaultsService;

  constructor(config: HyperbrowserConfig = {}) {
    const apiKey = config.apiKey || process.env["HYPERBROWSER_API_KEY"];
    const baseUrl =
      config.baseUrl || process.env["HYPERBROWSER_BASE_URL"] || "https://api.hyperbrowser.ai";
    const timeout = config.timeout || 30000;
    const runtimeProxyOverride = config.runtimeProxyOverride?.trim() || undefined;
    if (!apiKey) {
      throw new HyperbrowserError(
        "API key is required - either pass it in config or set HYPERBROWSER_API_KEY environment variable"
      );
    }

    const { httpsAgent } = createClientNetworkRuntime(config);

    this.sessions = new SessionsService(apiKey, baseUrl, timeout, httpsAgent);
    this.scrape = new ScrapeService(apiKey, baseUrl, timeout, httpsAgent);
    this.crawl = new CrawlService(apiKey, baseUrl, timeout, httpsAgent);
    this.extract = new ExtractService(apiKey, baseUrl, timeout, httpsAgent);
    this.profiles = new ProfilesService(apiKey, baseUrl, timeout, httpsAgent);
    this.extensions = new ExtensionService(apiKey, baseUrl, timeout, httpsAgent);
    this.web = new WebService(apiKey, baseUrl, timeout, httpsAgent);
    this.team = new TeamService(apiKey, baseUrl, timeout, httpsAgent);
    this.computerAction = new ComputerActionService(apiKey, baseUrl, timeout, httpsAgent);
    this.sandboxes = new SandboxesService(
      apiKey,
      baseUrl,
      timeout,
      runtimeProxyOverride,
      httpsAgent
    );
    this.volumes = new VolumesService(apiKey, baseUrl, timeout, httpsAgent);
    this.secrets = new SecretsService(apiKey, baseUrl, timeout, httpsAgent);
    this.vaults = new VaultsService(apiKey, baseUrl, timeout, httpsAgent);

    this.agents = {
      browserUse: new BrowserUseService(apiKey, baseUrl, timeout, httpsAgent),
      claudeComputerUse: new ClaudeComputerUseService(apiKey, baseUrl, timeout, httpsAgent),
      cua: new CuaService(apiKey, baseUrl, timeout, httpsAgent),
      hyperAgent: new HyperAgentService(apiKey, baseUrl, timeout, httpsAgent),
      geminiComputerUse: new GeminiComputerUseService(apiKey, baseUrl, timeout, httpsAgent),
      grokComputerUse: new GrokComputerUseService(apiKey, baseUrl, timeout, httpsAgent),
      metaComputerUse: new MetaComputerUseService(apiKey, baseUrl, timeout, httpsAgent),
      jevComputerUse: new JevComputerUseService(apiKey, baseUrl, timeout, httpsAgent),
    };
  }
}
