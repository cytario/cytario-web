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
}

/** Map backend notification status (which includes "warning") to ToastVariant. */
export const toToastVariant = (status: string): ToastVariant =>
  status === "warning" ? "info" : (status as ToastVariant);
