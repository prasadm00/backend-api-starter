import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAppDispatch } from "@/app/hooks";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { applyServerErrors } from "@/lib/formErrors";
import { isApiError } from "@/lib/errors";
import { Button } from "@/components/ui/Button";
import { Field } from "@/components/ui/Field";
import { useLoginMutation, useRegisterMutation } from "@/features/auth/authApi";
import { GoogleButton } from "@/features/auth/GoogleButton";
import { passwordStrength, registerSchema, type RegisterValues } from "@/features/auth/schemas";
import { toast } from "@/features/ui/uiSlice";

const STRENGTH = ["Too weak", "Weak", "Okay", "Good", "Strong"];

export default function RegisterPage() {
  useDocumentTitle("Create account");
  const navigate = useNavigate();
  const location = useLocation();
  const dispatch = useAppDispatch();
  const from = (location.state as { from?: string } | null)?.from ?? "/";
  const [registerUser] = useRegisterMutation();
  const [login] = useLoginMutation();

  const {
    register,
    handleSubmit,
    setError,
    control,
    formState: { errors, isSubmitting },
  } = useForm<RegisterValues>({
    resolver: zodResolver(registerSchema),
    mode: "onTouched", // validate a field after the user leaves it, then on each change
    defaultValues: { email: "", password: "", confirmPassword: "" },
  });
  // useWatch re-renders only this component when the password changes.
  const password = useWatch({ control, name: "password" });
  const strength = passwordStrength(password);

  const onSubmit = async ({ email, password }: RegisterValues) => {
    try {
      await registerUser({ email, password }).unwrap();
      await login({ email, password }).unwrap(); // sign straight in after registering
      dispatch(toast.success("Account created. Welcome!"));
      navigate(from, { replace: true });
    } catch (err) {
      if (isApiError(err) && err.status === 409)
        setError("email", { message: "An account with this email already exists." });
      else applyServerErrors(err, setError, ["email", "password"]);
    }
  };

  return (
    <section className="auth-card card">
      <h1>Create account</h1>
      <GoogleButton returnTo={from} />
      <div className="divider" role="separator">
        <span>or sign up with email</span>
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
          autoComplete="new-password"
          hint="At least 10 characters."
          error={errors.password?.message}
          {...register("password")}
        />
        {password && (
          <div className="strength" aria-live="polite">
            <meter min={0} max={4} value={strength} aria-label="Password strength" />
            <span className="small muted">{STRENGTH[strength]}</span>
          </div>
        )}
        <Field
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          error={errors.confirmPassword?.message}
          {...register("confirmPassword")}
        />
        <Button type="submit" size="lg" className="btn-block" loading={isSubmitting}>
          Create account
        </Button>
      </form>
      <p className="muted">
        Already have an account?{" "}
        <Link to="/login" state={location.state}>
          Sign in
        </Link>
      </p>
    </section>
  );
}
