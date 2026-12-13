# ShopWave frontend

React storefront for the e-commerce API in [`../be`](../be). Customers browse products, keep a cart, place orders (stock is reserved), pay through Stripe Checkout (test mode) and track orders. Admins manage the catalogue.

**Stack:** React 19, TypeScript (strict), Vite, Redux Toolkit + RTK Query, React Router 7, React Hook Form + Zod, Vitest + Testing Library + MSW, ESLint, Prettier, nginx (production).

## Run it

```bash
# 1. Backend (from ../be): Postgres + Redis, migrations, then the API on :3000
cd ../be && docker compose up -d db cache && npx prisma migrate deploy && npm run dev

# 2. Frontend (this folder) on http://localhost:5180
cp .env.example .env.local
npm install
npm run dev
```

The backend `.env` must allow the frontend origin, and Stripe must return to the frontend:

```
CORS_ORIGINS=http://localhost:5180,http://localhost:3000
PUBLIC_BASE_URL=http://localhost:5180
```

To test as an admin, create one with `ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run seed:admin` in `../be`. To see payments complete locally, run `stripe listen --forward-to localhost:3000/api/v1/webhooks/stripe` and put the printed secret in `STRIPE_WEBHOOK_SECRET`. Test card: `4242 4242 4242 4242`.

| Script                                                  | What it does                                       |
| ------------------------------------------------------- | -------------------------------------------------- |
| `npm run dev`                                           | Dev server with HMR, proxies `/api` to the backend |
| `npm run build`                                         | Type check, then production build into `dist/`     |
| `npm run preview`                                       | Serve the production build locally                 |
| `npm test` / `npm run test:watch`                       | Unit and component tests                           |
| `npm run lint` / `npm run typecheck` / `npm run format` | Code quality                                       |

## Google sign-in

```
"Continue with Google" ─▶ GET /api/v1/auth/google ─▶ { url } + signed state/PKCE cookie
  ─▶ browser goes to Google ─▶ Google redirects to the API callback
  ─▶ API verifies state + ID token, sets the HttpOnly refresh cookie
  ─▶ 303 redirect to /oauth/google ─▶ app restores the session from the cookie ─▶ back to the page you were on
```

Errors come back as a short code (`/login?oauth_error=CANCELLED`) and the frontend picks the wording. Requires `FRONTEND_URL=http://localhost:5180` in the backend `.env`; without it the callback keeps its old JSON response. In Google Cloud Console the authorised redirect URI must equal the backend's `GOOGLE_CALLBACK_URL`.

## Folder structure

```
src/
  app/          store, typed hooks, listener middleware, router
  config/       validated environment variables
  lib/          network layer (baseQuery, api), formatting, storage, errors
  features/     one folder per domain: slice + API endpoints + feature components
    auth/  cart/  products/  orders/  admin/  ui/
  components/   reusable UI (Button, Modal, Field, Pagination...) and layout
  hooks/        reusable hooks (debounce, countdown, online status...)
  pages/        route components (lazy loaded)
  styles/       global CSS with design tokens
  test/         MSW server, render helper
```

Features are grouped by domain, not by file type, so everything about "orders" lives in one place.

## How a request flows

```
Component  ─ useGetOrdersQuery() ─▶ RTK Query cache ─ miss ─▶ baseQuery
                                                              ├─ adds Authorization: Bearer <token from Redux>
                                                              ├─ 401? ─▶ POST /auth/refresh (HttpOnly cookie, single-flight)
                                                              │          ├─ ok   ─▶ store new token, replay request
                                                              │          └─ fail ─▶ sessionExpired ─▶ toast + clear cache
                                                              ├─ GET + network/5xx? ─▶ retry with backoff (max 2)
                                                              └─ any error ─▶ normalised to ApiError { status, code, message, fieldErrors }
Mutation succeeds ─▶ invalidatesTags ─▶ every query that provides those tags refetches
```

Browser → `/api/v1/...` on its own origin → Vite proxy (dev) or nginx (prod) → backend. Same origin means no CORS preflights and a first-party refresh cookie.

## Concept map: where to learn each concept

### React

| Concept                                             | Where                                                                                         |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Function components, props, composition, `children` | `components/ui/*`                                                                             |
| `useState`, controlled inputs                       | `pages/ProductsPage.tsx` (search), `components/ui/QuantityStepper.tsx`                        |
| `useEffect` with cleanup                            | `hooks/useDebounce.ts`, `hooks/useCountdown.ts`, `components/ui/Toaster.tsx`                  |
| `useRef` (DOM refs and mutable values)              | `components/ui/Modal.tsx`, `pages/ProductsPage.tsx`                                           |
| `useCallback`, `memo`                               | `pages/ProductsPage.tsx`, `components/ui/Pagination.tsx`, `features/products/ProductCard.tsx` |
| `useId` for accessible labels                       | `components/ui/Field.tsx`                                                                     |
| `useSyncExternalStore`                              | `hooks/useOnlineStatus.ts`                                                                    |
| Custom hooks                                        | `hooks/*`                                                                                     |
| `ref` as a prop (React 19, no `forwardRef`)         | `components/ui/Field.tsx`                                                                     |
| Portals                                             | `components/ui/Modal.tsx`                                                                     |
| Error boundaries (class component)                  | `components/ErrorBoundary.tsx`                                                                |
| `lazy` + `Suspense` code splitting                  | `app/router.tsx`, `components/layout/AppLayout.tsx`                                           |
| Conditional rendering, lists, keys                  | every page                                                                                    |
| StrictMode                                          | `main.tsx`                                                                                    |

### Redux Toolkit

| Concept                                                       | Where                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------- |
| `configureStore`, combining reducers, store factory for tests | `app/store.ts`                                             |
| `createSlice`, Immer "mutations"                              | `features/cart/cartSlice.ts`                               |
| `prepare` callbacks (keep reducers pure)                      | `features/ui/uiSlice.ts`                                   |
| Lazy initial state from `localStorage`                        | `features/cart/cartSlice.ts`, `features/ui/uiSlice.ts`     |
| `createAsyncThunk` with `condition`                           | `features/auth/authSlice.ts` (`bootstrapSession`)          |
| Plain thunks with business rules                              | `features/cart/cartSlice.ts` (`addToCart`)                 |
| Memoised selectors (`createSelector`)                         | `features/cart/cartSlice.ts`, `features/auth/authSlice.ts` |
| Typed hooks (`useAppSelector`...)                             | `app/hooks.ts`                                             |
| Listener middleware (side effects)                            | `app/listeners.ts`                                         |
| Normalised state (keyed by id)                                | `features/cart/cartSlice.ts`                               |

### RTK Query (server state)

| Concept                                                                | Where                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------ |
| One API slice + `injectEndpoints` per feature                          | `lib/api.ts`, `features/*/…Api.ts`                                 |
| Custom base query: auth header, refresh-and-retry, error normalisation | `lib/baseQuery.ts`                                                 |
| `transformResponse`                                                    | all endpoints                                                      |
| Tags: `providesTags` / `invalidatesTags` (LIST + per-id)               | `features/products/productsApi.ts`, `features/orders/ordersApi.ts` |
| Optimistic updates with rollback                                       | `setProductStatus`, `cancelOrder`                                  |
| Updating another endpoint's cache                                      | `getPaymentStatus` → `getOrder`                                    |
| Polling                                                                | `pages/CheckoutReturnPage.tsx`                                     |
| Dependent queries (`skip`)                                             | `pages/OrderDetailPage.tsx`                                        |
| Prefetching on hover                                                   | `features/products/ProductCard.tsx`                                |
| `isLoading` vs `isFetching` (first load vs background)                 | `pages/ProductsPage.tsx`                                           |
| Request dedupe (many components, one request)                          | `features/cart/CartLineRow.tsx`                                    |
| `unwrap()` for imperative flows                                        | `pages/CartPage.tsx`, `pages/LoginPage.tsx`                        |
| Refetch on focus / reconnect                                           | `lib/api.ts` + `setupListeners` in `app/store.ts`                  |
| Cache reset on logout                                                  | `features/auth/authApi.ts`                                         |

### Routing

| Concept                                                               | Where                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Data router, nested routes, layout route with `<Outlet>`              | `app/router.tsx`                                                        |
| Protected / role-based / guest-only routes                            | `features/auth/RouteGuards.tsx`                                         |
| Redirect back after login (`location.state.from`)                     | `RouteGuards.tsx`, `pages/LoginPage.tsx`                                |
| URL as state (`useSearchParams`)                                      | `pages/ProductsPage.tsx`, `pages/OrdersPage.tsx`                        |
| Route params                                                          | `pages/ProductDetailPage.tsx`                                           |
| `NavLink` active state, 404, router error element, scroll restoration | `components/layout/*`, `pages/NotFoundPage.tsx`, `pages/RouteError.tsx` |

### Forms

| Concept                                                                    | Where                                           |
| -------------------------------------------------------------------------- | ----------------------------------------------- |
| React Hook Form + Zod schema resolver                                      | `pages/LoginPage.tsx`, `pages/RegisterPage.tsx` |
| Cross-field validation (confirm password)                                  | `features/auth/schemas.ts`                      |
| Validation modes, `useWatch` (strength meter)                              | `pages/RegisterPage.tsx`                        |
| Mapping server 422 errors onto fields                                      | `lib/formErrors.ts`                             |
| Create/edit with one form, `reset`, dirty fields → PATCH only what changed | `features/admin/ProductFormModal.tsx`           |
| Number inputs (`valueAsNumber`)                                            | `features/admin/ProductFormModal.tsx`           |

### Auth and security

| Concept                                                   | Where                                |
| --------------------------------------------------------- | ------------------------------------ |
| Access token in memory, refresh token in HttpOnly cookie  | `features/auth/authSlice.ts`         |
| Silent session restore on page load                       | `bootstrapSession` in `authSlice.ts` |
| Single-flight refresh (rotating refresh tokens)           | `lib/refresh.ts`                     |
| Cross-tab logout (`storage` event)                        | `hooks/useCrossTabSync.ts`           |
| Validating data read from `localStorage`                  | `lib/storage.ts`                     |
| Never trusting the payment redirect; polling server truth | `pages/CheckoutReturnPage.tsx`       |
| Content-Security-Policy without inline scripts            | `nginx.conf`, `public/theme-init.js` |
| Client guards are UX; the server enforces access          | `features/auth/RouteGuards.tsx`      |

### UX, accessibility, styling

| Concept                                                                           | Where                                                 |
| --------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Loading skeletons, empty, error + retry states                                    | `components/ui/States.tsx`, pages                     |
| Toast notifications through Redux                                                 | `features/ui/uiSlice.ts`, `components/ui/Toaster.tsx` |
| Global error toast for failed mutations                                           | `app/listeners.ts`                                    |
| Debounced search                                                                  | `hooks/useDebounce.ts`                                |
| Live countdown                                                                    | `hooks/useCountdown.ts`, `pages/OrderDetailPage.tsx`  |
| Offline banner                                                                    | `hooks/useOnlineStatus.ts`                            |
| Dark mode with CSS variables, no flash on load                                    | `styles/global.css`, `public/theme-init.js`           |
| Focus trap, Escape to close, focus restore                                        | `components/ui/Modal.tsx`                             |
| ARIA (`aria-invalid`, `aria-describedby`, `aria-live`, `aria-current`), skip link | `Field.tsx`, `Pagination.tsx`, `AppLayout.tsx`        |
| Responsive layout (grid, `clamp`, media queries), reduced motion                  | `styles/global.css`                                   |
| Money math in integer cents, `Intl` formatting                                    | `lib/format.ts`                                       |

### Testing, tooling, deployment

| Concept                                                             | Where                                                     |
| ------------------------------------------------------------------- | --------------------------------------------------------- |
| Reducer and selector unit tests                                     | `features/cart/cartSlice.test.ts`                         |
| Testing the network layer with MSW (refresh flow, no retry on POST) | `lib/baseQuery.test.ts`                                   |
| Component tests with user events                                    | `pages/LoginPage.test.tsx`, `pages/ProductsPage.test.tsx` |
| Test render helper with store + router                              | `test/render.tsx`                                         |
| Validated env vars                                                  | `config/env.ts`                                           |
| Path aliases (`@/`), strict TypeScript                              | `tsconfig.json`, `vite.config.ts`                         |
| Vendor chunk splitting for caching                                  | `vite.config.ts`                                          |
| Multi-stage Docker build, nginx SPA fallback, caching headers       | `Dockerfile`, `nginx.conf`                                |
| CI job                                                              | `../../.github/workflows/ci.yml`                          |

## Suggested learning order

1. `main.tsx` → `app/store.ts` → `app/router.tsx`: how the app boots.
2. `features/cart/cartSlice.ts`: pure client state with Redux Toolkit.
3. `lib/api.ts` → `features/products/productsApi.ts` → `pages/ProductsPage.tsx`: server state with RTK Query.
4. `lib/baseQuery.ts` + `lib/refresh.ts` + `features/auth/authSlice.ts`: real-world auth.
5. `pages/OrderDetailPage.tsx` + `pages/CheckoutReturnPage.tsx`: optimistic updates, polling, payment flow.
6. `features/admin/ProductFormModal.tsx`: complex forms.
7. The `*.test.ts(x)` files: how each piece is tested.

## Known limits

- The cart lives in the browser (the API has no cart endpoint), so it doesn't follow the user across devices.
- Product images are generated placeholders; the API has no image field.
