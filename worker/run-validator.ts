import validateRunSchema from "./generated/run-validator.mjs";

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

function semanticPublicRun(value: Record<string, unknown>): boolean {
  const benchmark = value.benchmark as Record<string, unknown> | undefined;
  const variant = value.variant as Record<string, unknown> | undefined;
  const build = value.build as Record<string, unknown> | undefined;
  const correctness = value.correctness as Record<string, unknown> | undefined;
  const counters = correctness?.workCounters as Record<string, unknown> | undefined;
  const conditions = value.conditions as Record<string, unknown> | undefined;
  if (!benchmark || !variant || !build || !correctness || !counters || !conditions) {
    return false;
  }

  const capabilities = value.capabilities as Record<string, unknown> | undefined;
  if (capabilities && capabilities.measurementBatchSize !== undefined) {
    const batch = capabilities.measurementBatchSize;
    if (!Number.isSafeInteger(batch) || Number(batch) < 1) {
      return false;
    }
  }
  return true;
}

export function validateRun(value: unknown): ValidationResult {
  const schemaValid = validateRunSchema(value);
  if (!schemaValid) {
    const errors = (validateRunSchema.errors ?? []).map((error) =>
      `${error.instancePath ?? ""} ${error.message ?? "invalid"}`.trim()
    );
    return { ok: false, errors };
  }
  const semanticValid = semanticPublicRun(value as Record<string, unknown>);
  return {
    ok: semanticValid,
    errors: semanticValid ? [] : ["semantic run invariant denied"],
  };
}
