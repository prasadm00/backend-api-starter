import { isRouteErrorResponse, Link, useRouteError } from "react-router-dom";

/** Router-level error page (e.g. a lazy chunk failed to load after a deploy). */
export function RouteError() {
  const error = useRouteError();
  const message = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`
    : error instanceof Error
      ? error.message
      : "Unknown error";
  return (
    <main className="container main">
      <div className="state state-error" role="alert">
        <h1>Something went wrong</h1>
        <p>{message}</p>
        <p>
          <button className="btn btn-secondary btn-md" onClick={() => location.reload()}>
            Reload
          </button>{" "}
          <Link to="/">Go home</Link>
        </p>
      </div>
    </main>
  );
}
