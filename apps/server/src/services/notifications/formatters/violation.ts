/**
 * Shared violation formatting utilities
 */

import { SEVERITY_LEVELS, describeViolationFinding } from '@tracearr/shared';
import { getSetting } from '../../settings.js';
import type { ViolationWithDetails } from '../types.js';

/**
 * Get the severity display info for a violation
 */
export function getSeverityInfo(severity: string): { label: string; color: number } {
  const severityInfo = SEVERITY_LEVELS[severity as keyof typeof SEVERITY_LEVELS];
  const colors: Record<string, number> = {
    low: 0x3498db,
    warning: 0xf39c12,
    high: 0xe74c3c,
  };
  return {
    label: severityInfo?.label ?? severity,
    color: colors[severity] ?? 0x3498db,
  };
}

/**
 * What the rule hit found, worded as on the violation page and in the owner's units. The alert
 * matters more than its units, so a setting that cannot be read leaves them metric.
 */
export async function violationFinding(violation: ViolationWithDetails): Promise<string | null> {
  const unitSystem = await getSetting('unitSystem').catch(() => 'metric' as const);
  return describeViolationFinding(violation, unitSystem, {
    userNames: violation.userNames,
    withLists: true,
  });
}

/**
 * Format violation for plain text (ntfy, apprise, pushover)
 */
export function formatViolationMessage(violation: ViolationWithDetails): string {
  const userName = violation.user.identityName ?? violation.user.username;
  const ruleName = violation.rule.name;
  const severity = violation.severity;

  return `User ${userName} triggered ${ruleName} (${SEVERITY_LEVELS[severity].label} severity)`;
}
