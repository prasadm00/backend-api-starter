import type { OrderStatus, PaymentStatus, ProductStatus } from "@/types/api";

type AnyStatus = OrderStatus | PaymentStatus | ProductStatus | "NONE";

const tone: Record<AnyStatus, "success" | "warning" | "danger" | "neutral"> = {
  PAID: "success",
  COMPLETED: "success",
  ACTIVE: "success",
  PENDING_PAYMENT: "warning",
  PENDING: "warning",
  CANCELLED: "neutral",
  INACTIVE: "neutral",
  NONE: "neutral",
  EXPIRED: "danger",
  FAILED: "danger",
};

const label = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");

export function StatusBadge({ status }: { status: AnyStatus }) {
  return <span className={`badge badge-${tone[status]}`}>{label(status)}</span>;
}
