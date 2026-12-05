/** The refusal copy a free organization sees on a private provider. */
export const UPGRADE_NOTE =
  "Your organization is on the free plan — private connections need a paid plan.";

export const UPGRADE_LABEL = "Upgrade plan";

/**
 * The self-serve upgrade target, scoped to the org the request acts in.
 * Undefined on a host without a portal.
 */
export function upgradeUrlFor(organization: string, portal?: string): string | undefined {
  if (!portal) return undefined;
  return `${portal.replace(/\/+$/, "")}/billing?org=${encodeURIComponent(organization)}`;
}
