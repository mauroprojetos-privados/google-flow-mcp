export type FlowErrorCode =
  | "validation_error"
  | "account_not_found"
  | "login_required"
  | "flow_access_unavailable"
  | "ui_changed"
  | "unsupported_option"
  | "credit_limit_exceeded"
  | "extend_unavailable"
  | "generation_failed"
  | "generation_timeout"
  | "job_asset_identity_missing"
  | "generated_asset_not_found"
  | "download_failed"
  | "browser_error"
  | "internal_error";

/** Whether Flow may have billed the operation that failed. */
export type ChargeState = "yes" | "no" | "maybe";

/** What the agent should do next, so a failed paid call is never blindly resubmitted. */
export type NextAction =
  | "retry"
  | "fix_request"
  | "reconnect"
  | "poll_job"
  | "download_again"
  | "wait_and_retry"
  | "update_mcp"
  | "report";

export interface FlowErrorDetails {
  charged?: ChargeState | undefined;
  nextAction?: NextAction | undefined;
  jobId?: string | undefined;
}

export class FlowError extends Error {
  charged: ChargeState | undefined;
  nextAction: NextAction | undefined;
  jobId: string | undefined;

  constructor(
    public readonly code: FlowErrorCode,
    message: string,
    public readonly suggestions: string[] = [],
    details: FlowErrorDetails = {},
  ) {
    super(message);
    this.name = "FlowError";
    this.charged = details.charged;
    this.nextAction = details.nextAction;
    this.jobId = details.jobId;
  }
}

const CHARGE_TEXT: Record<ChargeState, string> = {
  no: "nothing was billed",
  yes: "Flow already billed the generation; repeating it would bill again",
  maybe: "Flow may have billed it; do not resubmit before checking",
};

const NEXT_ACTION_TEXT: Record<NextAction, string> = {
  retry: "the same call can be repeated safely",
  fix_request: "change the request (options, inputs or limit) before calling again",
  reconnect: "reconnect the account (flow_health says how), then call again",
  poll_job: "poll flow_job_status with the job ID; never generate again",
  download_again: "call flow_download_job with the job ID; never generate again",
  wait_and_retry: "wait a few minutes, then submit the request again",
  update_mcp: "Flow's interface changed: tell the user the MCP needs an update; do not retry",
  report: "report Flow's message to the user and let them decide",
};

const CAPACITY = /refund|high demand|try again later/i;

/** The charge state and next action a failure implies when the code itself did not say. */
export function defaultCharge(error: FlowError): { charged: ChargeState; nextAction: NextAction } {
  switch (error.code) {
    case "validation_error":
    case "unsupported_option":
    case "credit_limit_exceeded":
      return { charged: "no", nextAction: "fix_request" };
    case "account_not_found":
    case "login_required":
    case "flow_access_unavailable":
      return { charged: "no", nextAction: "reconnect" };
    case "extend_unavailable":
      return { charged: "no", nextAction: "report" };
    case "ui_changed":
      return { charged: /nothing was submitted/i.test(error.message) ? "no" : "maybe", nextAction: "update_mcp" };
    case "generation_failed":
      // "Audio generation failed. Please try a different prompt… You will be refunded" (seen 2026-11-24).
      if (/different prompt|audio generation failed/i.test(error.message)) {
        return { charged: /refund/i.test(error.message) ? "no" : "maybe", nextAction: "fix_request" };
      }
      if (CAPACITY.test(error.message)) return { charged: "no", nextAction: "wait_and_retry" };
      return { charged: "maybe", nextAction: "report" };
    case "generation_timeout":
      return { charged: "maybe", nextAction: "poll_job" };
    case "job_asset_identity_missing":
      return { charged: "yes", nextAction: "report" };
    case "generated_asset_not_found":
    case "download_failed":
      return { charged: "yes", nextAction: "download_again" };
    default:
      return { charged: "maybe", nextAction: error.jobId ? "poll_job" : "report" };
  }
}

/**
 * Fills in charged/nextAction/jobId. `submitted` is false while the request was still being
 * prepared (nothing reached Flow's Generate control), which makes any failure free.
 */
export function annotateCharge(error: unknown, context: { submitted?: boolean | undefined; jobId?: string | undefined } = {}): FlowError {
  const flowError = error instanceof FlowError
    ? error
    : new FlowError("internal_error", error instanceof Error ? error.message : String(error));
  if (context.jobId && !flowError.jobId) flowError.jobId = context.jobId;
  if (!flowError.charged) {
    if (context.submitted === false) {
      const fallback = defaultCharge(flowError).nextAction;
      flowError.charged = "no";
      flowError.nextAction ??= fallback === "poll_job" || fallback === "download_again" ? "retry" : fallback;
    } else {
      const fallback = defaultCharge(flowError);
      flowError.charged = fallback.charged;
      flowError.nextAction ??= fallback.nextAction;
    }
  }
  flowError.nextAction ??= defaultCharge(flowError).nextAction;
  return flowError;
}

export function errorText(error: unknown): string {
  const flowError = annotateCharge(error);
  const lines = [`Error (${flowError.code}): ${flowError.message}`];
  lines.push(`Charged: ${flowError.charged} (${CHARGE_TEXT[flowError.charged!]})`);
  lines.push(`Next action: ${flowError.nextAction} (${NEXT_ACTION_TEXT[flowError.nextAction!]})`);
  if (flowError.jobId) lines.push(`Job: ${flowError.jobId}`);
  if (flowError.suggestions.length) {
    lines.push("Suggestions:", ...flowError.suggestions.map((value) => `- ${value}`));
  }
  return lines.join("\n");
}
