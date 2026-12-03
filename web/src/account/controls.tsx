import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import type { FormEvent, InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes } from 'react';

export function useAction() {
  const [error, setError] = useState<Error | null>(null);
  const running = useRef(false);
  // Keep credentials and one-time mutation results out of long-lived query state.
  const mutation = useMutation({ mutationFn: (action: () => Promise<void>) => action(), gcTime: 0 });

  async function run(action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setError(null);
    try {
      await mutation.mutateAsync(action);
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error('The request failed. Try again.'));
    } finally {
      mutation.reset();
      running.current = false;
    }
  }

  return { run, pending: mutation.isPending, error, clearError: () => setError(null) };
}

export function submit(action: (data: FormData, form: HTMLFormElement) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    action(new FormData(form), form);
  };
}

export function value(data: FormData, name: string) {
  const entry = data.get(name);
  return typeof entry === 'string' ? entry : '';
}

type FieldProps = InputHTMLAttributes<HTMLInputElement> & { label: string; name: string; hint?: string; testID?: string; ref?: Ref<HTMLInputElement> };

export function Field({ label, name, hint, id, testID, ...input }: FieldProps) {
  const fallbackID = useId();
  const fieldID = id ?? fallbackID;
  const descriptions = [hint ? fieldID + '-hint' : undefined, input['aria-describedby']].filter(Boolean).join(' ');
  return (
    <div className="account-field">
      <label htmlFor={fieldID}>{label}</label>
      {hint && <small id={fieldID + '-hint'}>{hint}</small>}
      <input {...input} id={fieldID} name={name} data-testid={testID ?? name}
        aria-describedby={descriptions || undefined} />
    </div>
  );
}

type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & { label: string; name: string; hint?: string };

export function SelectField({ label, name, hint, children, ...select }: SelectProps) {
  const id = useId();
  return (
    <div className="account-field">
      <label htmlFor={id}>{label}</label>
      {hint && <small id={id + '-hint'}>{hint}</small>}
      <select {...select} id={id} name={name} data-testid={name} aria-describedby={hint ? id + '-hint' : undefined}>
        {children}
      </select>
    </div>
  );
}

export function PasswordField({ label = 'Password', name = 'password', fresh = false, required = true, hint, value, onChange, disabled }: {
  label?: string; name?: string; fresh?: boolean; required?: boolean; hint?: string;
  value?: string;
  onChange?: InputHTMLAttributes<HTMLInputElement>['onChange'];
  disabled?: boolean;
}) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-field">
      <Field label={label} id={name} name={name} type={visible ? 'text' : 'password'}
        value={value} onChange={onChange} disabled={disabled}
        autoComplete={fresh ? 'new-password' : 'current-password'} required={required} maxLength={1024}
        minLength={fresh ? 8 : undefined} hint={hint ?? (fresh ? 'At least 8 characters.' : undefined)} />
      <button className="text-button" type="button" onClick={() => setVisible(!visible)}>
        {visible ? 'Hide password' : 'Show password'}
      </button>
    </div>
  );
}

export function AccountFields({ invite = false, prefix = '' }: { invite?: boolean; prefix?: string }) {
  return (
    <>
      {!invite && <Field id={prefix + 'email'} name="email" label="Email" type="email" autoComplete="username" maxLength={254} required />}
      <Field id={prefix + 'display_name'} name="display_name" label="Display name (optional)" autoComplete="name" maxLength={128} />
      <Field id={prefix + 'username'} name="username" label="Username (optional)" autoComplete={invite ? 'username' : 'off'}
        autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={64} />
      <PasswordField name={prefix + 'password'} fresh />
    </>
  );
}

export function newAccount(data: FormData, prefix = '') {
  return {
    email: value(data, 'email').trim() || undefined,
    display_name: value(data, 'display_name').trim() || undefined,
    username: value(data, 'username').trim() || undefined,
    password: value(data, prefix + 'password'),
  };
}

export function VerificationField({ recovery = false, autoFocus = false }: { recovery?: boolean; autoFocus?: boolean }) {
  return recovery
    ? <Field label="Recovery code" name="recovery_code" autoComplete="off" autoCapitalize="none" spellCheck={false} required autoFocus={autoFocus} />
    : <Field label="Authenticator code" name="totp_code" inputMode="numeric" autoComplete="one-time-code"
        pattern="[0-9]{6}" maxLength={6} required autoFocus={autoFocus} />;
}

export function ActionError({ error }: { error: Error | null }) {
  return error && <p role="alert" className="inline-error">{error.message}</p>;
}

export function SubmitButton({ pending, children, disabled = false }: { pending: boolean; children: ReactNode; disabled?: boolean }) {
  return <button type="submit" className="primary-button" disabled={pending || disabled}>{pending ? 'Working…' : children}</button>;
}
