import {
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { saveExpiryStateResult } from "../cli/io.ts";
import { resolveConfigPath, resolveExpiryStatePath } from "../cli/paths.ts";

import type { MigrationPlan } from "./plan.ts";

type AppliedMigration = {
  readonly v2ConfigPath: string;
  readonly v2ExpiresPath: string;
};

type ApplyResult =
  | { readonly ok: true; readonly value: AppliedMigration }
  | {
      readonly ok: false;
      readonly error: string;
      readonly rollbackPerformed: boolean;
    };

/**
 * Writes one migration target through a same-directory temp file.
 *
 * @param targetPath - Final target path.
 * @param content - File content.
 * @returns {void} Nothing.
 */
function writeMigrationTarget(targetPath: string, content: string): void {
  const directoryPath = dirname(targetPath);
  const temporaryPath = join(
    directoryPath,
    `.migration.${Date.now()}.${process.pid}.tmp`,
  );

  writeFileSync(temporaryPath, content, "utf8");
  renameSync(temporaryPath, targetPath);
}

/**
 * Applies one previously built migration plan.
 *
 * @param plan - Validated migration plan.
 * @returns {ApplyResult} Written paths or a printable error.
 */
export function applyMigrationPlan(plan: MigrationPlan): ApplyResult {
  const v2ConfigPath = resolveConfigPath();
  const v2ExpiresPath = resolveExpiryStatePath("primary");
  if (existsSync(v2ConfigPath) || existsSync(v2ExpiresPath)) {
    return {
      error:
        "migrate-v1 apply is guarded: target v2 config or expires state already exists.",
      ok: false,
      rollbackPerformed: false,
    };
  }

  try {
    mkdirSync(dirname(v2ConfigPath), { recursive: true });
    writeMigrationTarget(v2ConfigPath, `${plan.migratedConfigToml}\n`);
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Failed to apply migration: ${error.message}`
          : "Failed to apply migration.",
      ok: false,
      rollbackPerformed: false,
    };
  }

  const stateSaveError = saveExpiryStateResult(v2ExpiresPath, {
    identity: "primary",
    trackedItems: plan.trackedItems,
    version: 1,
  });
  if (stateSaveError !== null) {
    // Only the config was published by this attempt.
    try {
      unlinkSync(v2ConfigPath);
    } catch {
      return {
        ok: false,
        error: `${stateSaveError} Failed to roll back the new config.`,
        rollbackPerformed: false,
      };
    }
    return { ok: false, error: stateSaveError, rollbackPerformed: true };
  }

  return {
    ok: true,
    value: {
      v2ConfigPath,
      v2ExpiresPath,
    },
  };
}
