/* eslint-disable react-refresh/only-export-components -- route table, not a component module */
import { lazy } from "react";
import { createBrowserRouter } from "react-router-dom";
import { AppLayout } from "@/components/layout/AppLayout";
import { GuestOnly, RequireAdmin, RequireAuth } from "@/features/auth/RouteGuards";
import { RouteError } from "@/pages/RouteError";
import ProductsPage from "@/pages/ProductsPage";

/**
 * CODE SPLITTING: each `lazy()` page becomes its own JS chunk, downloaded only when
 * the route is first visited. The landing page is imported eagerly because every
 * visitor needs it immediately.
 */
const ProductDetailPage = lazy(() => import("@/pages/ProductDetailPage"));
const CartPage = lazy(() => import("@/pages/CartPage"));
const LoginPage = lazy(() => import("@/pages/LoginPage"));
const RegisterPage = lazy(() => import("@/pages/RegisterPage"));
const OrdersPage = lazy(() => import("@/pages/OrdersPage"));
const OrderDetailPage = lazy(() => import("@/pages/OrderDetailPage"));
const CheckoutReturnPage = lazy(() => import("@/pages/CheckoutReturnPage"));
const AccountPage = lazy(() => import("@/pages/AccountPage"));
const AdminProductsPage = lazy(() => import("@/pages/admin/AdminProductsPage"));
const NotFoundPage = lazy(() => import("@/pages/NotFoundPage"));
const OAuthCallbackPage = lazy(() => import("@/pages/OAuthCallbackPage"));

export const router = createBrowserRouter([
  {
    element: <AppLayout />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <ProductsPage /> },
      { path: "products/:id", element: <ProductDetailPage /> },
      { path: "cart", element: <CartPage /> },
      // Backend redirects here after Google sign-in. Not behind GuestOnly: it must
      // decide where to go itself once the session is restored.
      { path: "oauth/google", element: <OAuthCallbackPage /> },

      {
        element: <GuestOnly />,
        children: [
          { path: "login", element: <LoginPage /> },
          { path: "register", element: <RegisterPage /> },
        ],
      },

      {
        element: <RequireAuth />,
        children: [
          { path: "orders", element: <OrdersPage /> },
          { path: "orders/:id", element: <OrderDetailPage /> },
          // Stripe redirects here. It only DISPLAYS state; the webhook decides what is paid.
          { path: "checkout/return", element: <CheckoutReturnPage /> },
          { path: "account", element: <AccountPage /> },
          {
            path: "admin",
            element: <RequireAdmin />,
            children: [{ path: "products", element: <AdminProductsPage /> }],
          },
        ],
      },

      { path: "*", element: <NotFoundPage /> },
    ],
  },
]);
