import { Link } from "react-router-dom";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { EmptyState } from "@/components/ui/States";

export default function NotFoundPage() {
  useDocumentTitle("Page not found");
  return (
    <EmptyState
      title="Page not found"
      description="The page you are looking for doesn't exist or was moved."
      action={
        <Link to="/" className="btn btn-primary btn-md">
          Back to the shop
        </Link>
      }
    />
  );
}
