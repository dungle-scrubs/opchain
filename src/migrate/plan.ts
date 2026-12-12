import type { ExpiryTrackedItem } from "../expires/state.ts";
import { expandHomePath } from "../config/path-normalization.ts";
import { loadLegacyConfig } from "./load-legacy-config.ts";
import { loadLegacyExpires } from "./load-legacy-expires.ts";
import { readOpItemJson } from "../op/item-json.ts";
import { parseExpiryTrackedItem } from "../commands/item-payload.ts";

import type { CliOptions } from "../cli/options.ts";
import {
  resolveLegacyConfigPath,
  resolveLegacyExpiresPath,
} from "../cli/paths.ts";
import type { RuntimeResult } from "../cli/result.ts";
import { resolveTokenForAccount } from "../cli/token-context.ts";

export type MigrationPlan = {
  readonly canApply: boolean;
  readonly expiresRecordCount: number;
  readonly legacyConfigPath: string;
  readonly legacyExpiresPath: string;
  readonly migratedConfigToml: string;
  readonly outputLines: readonly string[];
  readonly projectsDirHomeExpanded: boolean;
  readonly trackedItems: readonly ExpiryTrackedItem[];
};

type LegacyExpiryResolution = {
  readonly canApply: boolean;
  readonly outputLines: readonly string[];
  readonly trackedItems: readonly ExpiryTrackedItem[];
};

/**
 * Escapes a string for safe embedding inside a TOML basic string.
 *
 * Applies TOML basic-string escaping rules: backslash and double-quote are
 * escaped, the named control shorthands are used where TOML defines them, and
 * any remaining control character is emitted as a `\uXXXX` escape. The result
 * is intended to be wrapped in double quotes; parsing it back with the same
 * TOML parser reproduces the original value exactly.
 *
 * @param value - Raw string value to escape.
 * @returns {string} Escaped contents for a double-quoted TOML basic string.
 */
export function escapeTomlString(value: string): string {
  let result = "";

  for (const char of value) {
    switch (char) {
      case "\\":
        result += "\\\\";
        break;
      case '"':
        result += '\\"';
        break;
      case "\b":
        result += "\\b";
        break;
      case "\t":
        result += "\\t";
        break;
      case "\n":
        result += "\\n";
        break;
      case "\f":
        result += "\\f";
        break;
      case "\r":
        result += "\\r";
        break;
      default: {
        const codePoint = char.codePointAt(0) ?? 0;
        if (codePoint <= 0x1f || codePoint === 0x7f) {
          result += `\\u${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
        } else {
          result += char;
        }
        break;
      }
    }
  }

  return result;
}

type MigrationSettings = {
  readonly projectsDir: string;
  readonly expiresThreshold: number;
  readonly readAccount: string;
  readonly writeAccount: string;
};

function buildMigratedConfigToml(settings: MigrationSettings): string {
  return [
    "[defaults]",
    `projects_dir = "${escapeTomlString(settings.projectsDir)}"`,
    `expires_threshold_days = ${settings.expiresThreshold}`,
    "",
    "[identities.primary]",
    'default_mode = "auto"',
    'vaults = ["Example"]',
    "",
    "[identities.primary.profiles.read]",
    `keychain_account = "${escapeTomlString(settings.readAccount)}"`,
    "",
    "[identities.primary.profiles.write]",
    `keychain_account = "${escapeTomlString(settings.writeAccount)}"`,
    "",
  ].join("\n");
}

/**
 * Resolves legacy expiry records into canonical tracked items when possible.
 *
 * @param options - Parsed CLI options.
 * @param readAccount - Legacy read-account name.
 * @param legacyExpiryRecords - Parsed legacy expiry records.
 * @returns {Promise<LegacyExpiryResolution>} Resolution output and canonical items.
 */
async function resolveLegacyExpiryRecords(
  options: CliOptions,
  readAccount: string | null,
  legacyExpiryRecords: readonly ReturnType<typeof loadLegacyExpires>[number][],
): Promise<LegacyExpiryResolution> {
  if (legacyExpiryRecords.length === 0) {
    return {
      canApply: true,
      outputLines: ["No legacy expiry records found in the v1 expires file."],
      trackedItems: [],
    };
  }

  if (readAccount === null) {
    return {
      canApply: false,
      outputLines: [
        "Cannot import legacy expiry records: legacy read_account is missing.",
      ],
      trackedItems: [],
    };
  }

  const tokenResult = await resolveTokenForAccount(options, readAccount, false);
  if (!tokenResult.ok) {
    return {
      canApply: false,
      outputLines: [
        `Cannot import legacy expiry records: ${tokenResult.error}`,
      ],
      trackedItems: [],
    };
  }

  let canApply = true;
  const outputLines: string[] = [];
  const trackedItems: ExpiryTrackedItem[] = [];

  for (const record of legacyExpiryRecords) {
    const itemResult = readOpItemJson(
      tokenResult.value,
      record.itemSelector,
      "Failed to resolve legacy expiry metadata.",
      "Invalid expiry tracking payload.",
    );
    if (!itemResult.ok) {
      canApply = false;
      outputLines.push(
        `Cannot import legacy expiry ${record.vaultName}/${record.itemSelector}: failed to resolve canonical metadata.`,
      );
      continue;
    }

    const trackedItem = parseExpiryTrackedItem(itemResult.value);
    if (typeof trackedItem === "string") {
      canApply = false;
      outputLines.push(
        `Cannot import legacy expiry ${record.vaultName}/${record.itemSelector}: invalid payload.`,
      );
      continue;
    }

    trackedItems.push(trackedItem);
    outputLines.push(
      `Import legacy expiry ${record.vaultName}/${record.itemSelector} -> ${trackedItem.vaultUuid}/${trackedItem.itemUuid} ${trackedItem.vaultTitle} / ${trackedItem.itemTitle}`,
    );
  }

  return {
    canApply,
    outputLines,
    trackedItems,
  };
}

/**
 * Builds the migration plan from legacy config and expiry state.
 *
 * @param options - Parsed CLI options.
 * @returns {Promise<RuntimeResult<MigrationPlan>>} Migration plan or a printable error.
 */
export async function buildMigrationPlan(
  options: CliOptions,
): Promise<RuntimeResult<MigrationPlan>> {
  const legacyConfigPath = resolveLegacyConfigPath();

  let legacyConfig: NonNullable<ReturnType<typeof loadLegacyConfig>>;
  try {
    const loadedLegacyConfig = loadLegacyConfig(legacyConfigPath);
    if (loadedLegacyConfig === null) {
      return {
        error: "Legacy v1 config not found.",
        ok: false,
      };
    }

    legacyConfig = loadedLegacyConfig;
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? `Legacy config ${error.message}`
          : "Legacy config is invalid.",
      ok: false,
    };
  }

  const settings: MigrationSettings = {
    projectsDir: expandHomePath(legacyConfig.projectsDir ?? "~/dev"),
    expiresThreshold: legacyConfig.expiresThreshold ?? 14,
    readAccount: legacyConfig.readAccount ?? "opchain-read",
    writeAccount: legacyConfig.writeAccount ?? "opchain-write",
  };
  const legacyExpiresPath = resolveLegacyExpiresPath();
  const legacyExpiryRecords = loadLegacyExpires(legacyExpiresPath);
  const outputLines = [
    `Legacy config: ${legacyConfigPath}`,
    `Legacy expires: ${legacyExpiresPath}`,
    `Map ${settings.readAccount} -> primary.read`,
    `Map ${settings.writeAccount} -> primary.write`,
    `Set defaults.projects_dir -> ${settings.projectsDir}`,
    `Set defaults.expires_threshold_days -> ${settings.expiresThreshold}`,
  ];

  const legacyExpiryResolution = await resolveLegacyExpiryRecords(
    options,
    legacyConfig.readAccount,
    legacyExpiryRecords,
  );

  return {
    ok: true,
    value: {
      canApply: legacyExpiryResolution.canApply,
      expiresRecordCount: legacyExpiryRecords.length,
      legacyConfigPath,
      legacyExpiresPath,
      migratedConfigToml: buildMigratedConfigToml(settings),
      outputLines: [...outputLines, ...legacyExpiryResolution.outputLines],
      projectsDirHomeExpanded:
        legacyConfig.projectsDir === null ||
        legacyConfig.projectsDir === "~" ||
        legacyConfig.projectsDir.startsWith("~/"),
      trackedItems: legacyExpiryResolution.trackedItems,
    },
  };
}
