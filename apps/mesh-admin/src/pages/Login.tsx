import { login } from "../lib/actions";
import { useAppState } from "../lib/store";
import { Button, Field, inputClass } from "../components/ui";

export function Login() {
  const { loginError } = useAppState();
  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <form
        className="flex w-full max-w-sm flex-col gap-4 rounded-lg border border-[var(--axis)] bg-[var(--surface)] p-6"
        onSubmit={(event) => {
          event.preventDefault();
          const password = String(new FormData(event.currentTarget).get("password") ?? "");
          void login(password);
        }}
      >
        <div>
          <h1 className="m-0 text-lg font-semibold">Mesh admin</h1>
          <p className="m-0 mt-1 text-sm text-[var(--ink-2)]">
            Enter the password set in <span className="mono">MESH_ADMIN_PASSWORD</span>.
          </p>
        </div>
        <Field label="Password">
          <input name="password" type="password" autoComplete="current-password" required className={inputClass} />
        </Field>
        {loginError === null ? null : (
          <p role="alert" className="m-0 text-sm text-[var(--ink)]">
            <span aria-hidden className="text-[var(--critical)]">
              ✕{" "}
            </span>
            {loginError}
          </p>
        )}
        <Button type="submit" kind="primary">
          Log in
        </Button>
      </form>
    </main>
  );
}
