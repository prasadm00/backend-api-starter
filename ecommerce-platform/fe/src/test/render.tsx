import type { ReactElement } from "react";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Provider } from "react-redux";
import { createMemoryRouter, RouterProvider, type RouteObject } from "react-router-dom";
import { createAppStore, type RootState } from "@/app/store";

interface Options {
  preloadedState?: Partial<RootState>;
  route?: string | { pathname: string; state?: unknown };
  /** Extra routes so tests can assert on navigation targets. */
  routes?: RouteObject[];
  path?: string;
}

/** Renders `ui` with a fresh store and an in-memory router, like the real app. */
export function renderWithProviders(ui: ReactElement, opts: Options = {}) {
  const store = createAppStore(opts.preloadedState);
  const router = createMemoryRouter(
    [{ path: opts.path ?? "/", element: ui }, ...(opts.routes ?? [])],
    { initialEntries: [opts.route ?? "/"] },
  );
  return {
    store,
    router,
    user: userEvent.setup(),
    ...render(
      <Provider store={store}>
        <RouterProvider router={router} />
      </Provider>,
    ),
  };
}
