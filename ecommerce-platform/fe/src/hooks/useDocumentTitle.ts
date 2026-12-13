import { useEffect } from "react";
import { env } from "@/config/env";

/** Sets the browser tab title per page (also read by screen readers on navigation). */
export function useDocumentTitle(title: string | undefined) {
  useEffect(() => {
    document.title = title ? `${title} · ${env.appName}` : env.appName;
  }, [title]);
}
