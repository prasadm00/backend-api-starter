import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Provider } from "react-redux";
import { RouterProvider } from "react-router-dom";
import { store } from "@/app/store";
import { router } from "@/app/router";
import "@/styles/global.css";

const container = document.getElementById("root");
if (!container) throw new Error("#root element missing from index.html");

// StrictMode double-invokes renders/effects in development to surface impure code.
createRoot(container).render(
  <StrictMode>
    <Provider store={store}>
      <RouterProvider router={router} />
    </Provider>
  </StrictMode>,
);
