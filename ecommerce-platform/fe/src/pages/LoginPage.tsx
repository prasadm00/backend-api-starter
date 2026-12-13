import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAppDispatch } from "@/app/hooks";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { applyServerErrors } from "@/lib/formErrors";
import { isApiError } from "@/lib/errors";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { useLoginMutation } from "@/features/auth/authApi";
import { GoogleButton } from "@/features/auth/GoogleButton";
import { googleErrorMessage } from "@/features/auth/google";
import { loginSchema, type LoginValues } from "@/features/auth/schemas";
import { toast } from "@/features/ui/uiSlice";

export default function LoginPage() {
  useDocumentTitle("Sign in");
  const navigate = useNavigate();
  const location = useLocation();
  const dispatch = useAppDispatch();
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  const [login] = useLoginMutation();
  // Set by the backend when a Google sign-in fails, e.g. /login?oauth_error=CANCELLED
  const [params] = useSearchParams();
  const oauthError = googleErrorMessage(params.get("oauth_error"), "login");

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<LoginValues>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: "", password: "" },
  });

  const onSubmit = async (values: LoginValues) => {
    try {
      const { user } = await login(values).unwrap();
      dispatch(toast.success(`Welcome back, ${user.email}`));
      navigate(from, { replace: true });
    } catch (err) {
      // 401 for any login failure (the API deliberately doesn't say which part was wrong).
      if (isApiError(err) && err.status === 401)
        setError("root.server", { message: "Incorrect email or password." });
      else applyServerErrors(err, setError, ["email", "password"]);
    }
  };

  return (
    <section className="auth-card card">
      <h1>Sign in</h1>
      {oauthError && (
        <div className="callout callout-danger" role="alert">
          {oauthError}
        </div>
      )}
      <GoogleButton returnTo={from} />
      <div className="divider" role="separator">
        <span>or sign in with email</span>
      </div>
      <form onSubmit={handleSubmit(onSubmit)} noValidate className="stack">
        {errors.root?.server && (
          <div className="callout callout-danger" role="alert">
            {errors.root.server.message}
          </div>
        )}
        <Field
          label="Email"
          type="email"
          autoComplete="email"
          autoFocus
          error={errors.email?.message}
          {...register("email")}
        />
        <Field
          label="Password"
          type="password"
          autoComplete="current-password"
          error={errors.password?.message}
          {...register("password")}
        />
        <Button type="submit" size="lg" className="btn-block" loading={isSubmitting}>
          Sign in
        </Button>
      </form>
      <p className="muted">
        New here?{" "}
        <Link to="/register" state={location.state}>
          Create an account
        </Link>
      </p>
    </section>
  );
}
