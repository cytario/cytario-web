import { type ToastVariant } from "@cytario/design";

export type NotificationType = "success" | "error" | "warning" | "info";

/** The call to action a flash may carry — a gate's refusal copy. */
export interface NotificationAction {
  href: string;
  label: string;
}

export interface NotificationInput {
  message: string;
  status?: NotificationType;
  duration?: number;
  action?: NotificationAction;
  /**
   * When the notice was raised. Part of a banner's dismissal identity: the
   * session flash is consumed on read, so an identical notice delivered later
   * must render again rather than matching an earlier dismissal.
   */
  dismissedAt?: number;
}

/** Map backend notification status (which includes "warning") to ToastVariant. */
export const toToastVariant = (status: string): ToastVariant =>
  status === "warning" ? "info" : (status as ToastVariant);
