import {
  OtlpDestinationResponse,
  OtlpDestinationTestResult,
  SetOtlpDestinationParams,
} from "../types/telemetry";
import { BaseService } from "./base";

const DESTINATION_PATH = "/telemetry/destination";
// The API waits for the destination to answer.
const DESTINATION_TEST_TIMEOUT_MS = 45_000;

/** The team's OpenTelemetry destination. A team has one. */
export class TelemetryDestinationService extends BaseService {
  /** `destination` is null when none is set. */
  async get(): Promise<OtlpDestinationResponse> {
    return this.request(DESTINATION_PATH);
  }

  /** Create the destination, or replace it. */
  async set(params: SetOtlpDestinationParams): Promise<OtlpDestinationResponse> {
    return this.request(DESTINATION_PATH, { method: "PUT", body: JSON.stringify(params) });
  }

  /** Delete the destination; sessions stop being exported. */
  async delete(): Promise<{ deleted: boolean }> {
    return this.request(DESTINATION_PATH, { method: "DELETE" });
  }

  /**
   * Send one test log and one test trace the way a session's telemetry is
   * sent. A destination that refuses them is reported in the result, not
   * thrown.
   */
  async test(): Promise<OtlpDestinationTestResult> {
    return this.request(`${DESTINATION_PATH}/test`, {
      method: "POST",
      timeout: Math.max(this.timeout, DESTINATION_TEST_TIMEOUT_MS),
    });
  }
}

/** Export of session telemetry over OpenTelemetry. */
export class TelemetryService {
  public readonly destination: TelemetryDestinationService;

  constructor(apiKey: string, baseUrl: string, timeout: number) {
    this.destination = new TelemetryDestinationService(apiKey, baseUrl, timeout);
  }
}
