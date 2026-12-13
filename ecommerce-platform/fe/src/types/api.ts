/** Shapes returned by the backend REST API (see be/docs/api/endpoints.md). */

export type Role = "ADMIN" | "USER";

export interface User {
  id: string;
  email: string;
  roles: Role[];
}

export type ProductStatus = "ACTIVE" | "INACTIVE";
export const CURRENCIES = ["USD", "EUR", "GBP", "INR"] as const;
export type Currency = (typeof CURRENCIES)[number];

export interface Product {
  id: string;
  name: string;
  description: string;
  /** Plain number, already converted from Decimal by the API. */
  price: number;
  currency: Currency;
  status: ProductStatus;
  /** Available (unreserved) units. */
  stock: number;
  createdAt: string;
  updatedAt: string;
}

export interface Pagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface Paginated<T> {
  items: T[];
  pagination: Pagination;
}

export type OrderStatus = "PENDING_PAYMENT" | "PAID" | "CANCELLED" | "EXPIRED";
export type PaymentStatus = "PENDING" | "COMPLETED" | "FAILED";

export interface OrderItem {
  id: string;
  orderId: string;
  productId: string;
  quantity: number;
  /** Prisma Decimal, serialised as a string. */
  unitPrice: string;
  lineTotal: string;
  product: { id: string; name: string; price: string };
}

export interface Payment {
  id: string;
  orderId: string;
  status: PaymentStatus;
  amount: string;
  currency: string;
  createdAt: string;
}

export interface Order {
  id: string;
  userId: string;
  status: OrderStatus;
  totalAmount: string;
  currency: Currency;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  items: OrderItem[];
  payments?: Payment[];
}

export interface PaymentState {
  orderId: string;
  orderStatus: OrderStatus;
  totalAmount: string;
  currency: Currency;
  paymentStatus: PaymentStatus | "NONE";
  paymentDetails: { id: string; status: PaymentStatus; createdAt: string } | null;
}

export interface CheckoutSession {
  checkoutUrl: string;
  sessionId: string;
}

/** The one error shape every failed request is normalised to (see lib/baseQuery.ts). */
export interface ApiError {
  /** HTTP status, or a transport-level marker. */
  status: number | "NETWORK" | "TIMEOUT" | "PARSE";
  /** Stable machine code from the API (e.g. "CONFLICT", "VALIDATION_ERROR"). */
  code: string;
  message: string;
  fieldErrors?: { field: string; message: string }[];
}
