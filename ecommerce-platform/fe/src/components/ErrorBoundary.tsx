import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
}
interface State {
  error: Error | null;
}

/**
 * Catches render-time errors in its subtree so one broken widget doesn't blank the whole
 * page. Error boundaries must still be class components. In production you'd report
 * `componentDidCatch` to a service such as Sentry.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("UI error boundary caught:", error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      this.props.fallback ?? (
        <div className="state state-error" role="alert">
          <h2>Something broke on this page</h2>
          <p>Try reloading. If it keeps happening, contact support.</p>
          <button className="btn btn-secondary btn-md" onClick={() => location.reload()}>
            Reload page
          </button>
        </div>
      )
    );
  }
}
