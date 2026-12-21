import { readExistingBazarrSessionGeneration } from "../renderer/bazarr-config.js";

/**
 * Parse a persisted `bazarr_session_generation` or
 * `bazarr_restart_expected_session_generation` value into a non-negative
 * `bigint`, returning `undefined` when absent or malformed.
 */
export function parseOptionalSessionGenBigInt(
  raw: number | string | undefined,
): bigint | undefined {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    return BigInt(raw);
  }
  return undefined;
}

/**
 * Parse a persisted session generation value into a non-negative `bigint`,
 * defaulting absent or malformed values to `0n`.
 */
export function parseSessionGenBigInt(raw: number | string | undefined): bigint {
  return parseOptionalSessionGenBigInt(raw) ?? 0n;
}

/**
 * Serialize a non-negative `bigint` session generation for `state.json`:
 * JSON number up to `Number.MAX_SAFE_INTEGER`, decimal string above so
 * arbitrary non-negative integers round-trip losslessly.
 */
export function serializeSessionGen(gen: bigint): number | string {
  return gen <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(gen) : gen.toString();
}

/**
 * Return the maximum of `current` and any valid non-negative integer sources.
 */
export function accumulateBazarrSessionGen(
  current: bigint,
  ...sources: Array<bigint | number | string | undefined>
): bigint {
  let max = current;
  for (const src of sources) {
    const val = typeof src === "bigint" ? (src >= 0n ? src : undefined) : parseOptionalSessionGenBigInt(src);
    if (val !== undefined && val > max) {
      max = val;
    }
  }
  return max;
}

/**
 * Return the maximum of `current` and any valid non-negative
 * `auth.session_generation` parsed from a Bazarr+ `config.yaml` string.
 */
export function accumulateBazarrSessionGenFromYaml(
  current: bigint,
  yamlText: string | null | undefined,
): bigint {
  if (!yamlText) return current;
  const diskGen = readExistingBazarrSessionGeneration(yamlText);
  return diskGen !== undefined && diskGen > current ? diskGen : current;
}

/**
 * Verify that `config.yaml` carries an `auth.session_generation` at least
 * `expectedGen` (always passes when `expectedGen` is absent or `0n`).
 */
export function bazarrConfigMeetsExpectedSessionGen(
  yamlText: string,
  expectedGen: bigint | undefined,
): boolean {
  if (expectedGen === undefined || expectedGen <= 0n) return true;
  const diskGen = readExistingBazarrSessionGeneration(yamlText);
  return diskGen !== undefined && diskGen >= expectedGen;
}
