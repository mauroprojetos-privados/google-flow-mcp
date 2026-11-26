import assert from "node:assert/strict";
import test from "node:test";
import { creditLimitProblem, creditsFromEstimate } from "../src/capabilities.js";
import { annotateCharge, errorText, FlowError } from "../src/errors.js";

test("reads the number in Flow's cost line", () => {
  assert.equal(creditsFromEstimate("Generating will use 7 credits"), 7);
  assert.equal(creditsFromEstimate("Vai usar 1.200 créditos"), 1200);
  assert.equal(creditsFromEstimate("Generating will use 1,200 credits"), 1200);
  assert.equal(creditsFromEstimate("No cost shown"), undefined);
  assert.equal(creditsFromEstimate(undefined), undefined);
});

test("refuses a quote above maxCredits or a missing quote, never without a cap", () => {
  assert.equal(creditLimitProblem("Generating will use 7 credits", undefined), undefined);
  assert.equal(creditLimitProblem(undefined, undefined), undefined);
  assert.equal(creditLimitProblem("Generating will use 7 credits", 7), undefined);
  assert.match(creditLimitProblem("Generating will use 10 credits", 4) ?? "", /quotes 10 credits.*maxCredits=4.*Nothing was submitted/);
  assert.match(creditLimitProblem(undefined, 20) ?? "", /showed no credit cost/);
});

test("a failure before submit is never billed and can be retried", () => {
  const error = annotateCharge(new FlowError("ui_changed", "Could not locate the prompt editor."), { submitted: false, jobId: "job-1" });
  assert.equal(error.charged, "no");
  assert.equal(error.nextAction, "update_mcp");
  const timeout = annotateCharge(new FlowError("generation_timeout", "slow"), { submitted: false });
  assert.equal(timeout.charged, "no");
  assert.equal(timeout.nextAction, "retry");
});

test("a failure after submit says whether Flow billed it and what to do", () => {
  const timeout = annotateCharge(new FlowError("generation_timeout", "slow"), { submitted: true, jobId: "j" });
  assert.deepEqual([timeout.charged, timeout.nextAction], ["maybe", "poll_job"]);
  const capacity = annotateCharge(new FlowError("generation_failed", 'Flow reported that the generation failed: "Flow is experiencing high demand... you will be refunded"'), { submitted: true });
  assert.deepEqual([capacity.charged, capacity.nextAction], ["no", "wait_and_retry"]);
  const audio = annotateCharge(new FlowError("generation_failed", 'Flow reported that the extend failed: "Failed Audio generation failed. Please try a different prompt or send feedback. You will be refunded for this generation."'), { submitted: true });
  assert.deepEqual([audio.charged, audio.nextAction], ["no", "fix_request"]);
  const download = annotateCharge(new FlowError("download_failed", "HTTP 500"), { submitted: true });
  assert.deepEqual([download.charged, download.nextAction], ["yes", "download_again"]);
  const plain = annotateCharge(new Error("boom"), { submitted: true, jobId: "j" });
  assert.equal(plain.code, "internal_error");
  assert.deepEqual([plain.charged, plain.nextAction], ["maybe", "poll_job"]);
});

test("an explicit charge state wins over the defaults", () => {
  const error = annotateCharge(new FlowError("generation_failed", "Generate is disabled.", [], { charged: "no", nextAction: "report" }), { submitted: true });
  assert.deepEqual([error.charged, error.nextAction], ["no", "report"]);
});

test("the error text carries the charge, next action and job", () => {
  const text = errorText(annotateCharge(new FlowError("credit_limit_exceeded", "Flow quotes 10 credits."), { submitted: false, jobId: "abc" }));
  assert.match(text, /^Error \(credit_limit_exceeded\): Flow quotes 10 credits\./);
  assert.match(text, /Charged: no \(nothing was billed\)/);
  assert.match(text, /Next action: fix_request/);
  assert.match(text, /Job: abc/);
});
