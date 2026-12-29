import { useMutation } from '@tanstack/react-query';
import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes } from 'react';
import { Tip } from '../components/ui/icon-button';
import './secret-field.css';

export function useAction() {
  const [error, setError] = useState<Error | null>(null);
  const running = useRef(false);
  // Keep credentials and one-time mutation results out of long-lived query state.
  const mutation = useMutation({
    mutationFn: (action: () => Promise<void>) => action(),
    gcTime: 0,
  });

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

type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'autoFocus'> & {
  label: string;
  name: string;
  hint?: string;
  testID?: string;
  ref?: Ref<HTMLInputElement>;
  /** Focus the input when mounted via effect rather than the HTML `autoFocus` attribute. */
  focusOnMount?: boolean;
  /** A class for the whole field, and a control placed after its input (SecretField's eye button). */
  fieldClass?: string;
  after?: ReactNode;
};

export function Field({
  label,
  name,
  hint,
  id,
  testID,
  ref,
  focusOnMount = false,
  fieldClass,
  after,
  ...input
}: FieldProps) {
  const fallbackID = useId();
  const fieldID = id ?? fallbackID;
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (focusOnMount) inputRef.current?.focus();
  }, [focusOnMount]);
  const setRef = (node: HTMLInputElement | null) => {
    inputRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };
  const descriptions = [hint ? fieldID + '-hint' : undefined, input['aria-describedby']]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={'account-field' + (fieldClass ? ' ' + fieldClass : '')}>
      <label htmlFor={fieldID}>{label}</label>
      {hint && <small id={fieldID + '-hint'}>{hint}</small>}
      <input
        {...input}
        ref={setRef}
        id={fieldID}
        name={name}
        data-testid={testID ?? name}
        aria-describedby={descriptions || undefined}
      />
      {after}
    </div>
  );
}

type SelectProps = SelectHTMLAttributes<HTMLSelectElement> & {
  label: string;
  name: string;
  hint?: string;
};

export function SelectField({ label, name, hint, children, ...select }: SelectProps) {
  const id = useId();
  return (
    <div className="account-field">
      <label htmlFor={id}>{label}</label>
      {hint && <small id={id + '-hint'}>{hint}</small>}
      <select
        {...select}
        id={id}
        name={name}
        data-testid={name}
        aria-describedby={hint ? id + '-hint' : undefined}
      >
        {children}
      </select>
    </div>
  );
}

type SecretFieldProps = Omit<FieldProps, 'type' | 'fieldClass' | 'after' | 'ref'> & {
  reveal?: string;
};

/**
 * SecretField: the one input for a password or any other secret a person types.
 *
 *   <SecretField label="Client secret" name="client_secret" reveal="client secret" autoComplete="off" />
 *
 * The value is masked until the eye button inside the field shows it. The
 * button reads "Show <reveal>" or "Hide <reveal>" ("password" unless told
 * otherwise). Clicking it leaves the text, the caret and the focus where they
 * were. Sign-in and new-password fields use PasswordField, which adds their
 * autofill hints and length rules. A secret Outpost shows once, to be copied,
 * is a CopyValue instead.
 */
export function SecretField({ reveal = 'password', ...field }: SecretFieldProps) {
  const [visible, setVisible] = useState(false);
  const action = (visible ? 'Hide ' : 'Show ') + reveal;
  const Icon = visible ? EyeOff : Eye;
  return (
    // Shown as text, a secret must not reach spell check or be capitalized for the person.
    <Field
      spellCheck={false}
      autoCapitalize="none"
      autoCorrect="off"
      {...field}
      type={visible ? 'text' : 'password'}
      fieldClass="secret-field"
      after={
        <Tip label={action}>
          {/* A mouse press must not take focus from the input being typed in. The
              name is text, not aria-label, so the input stays the one thing its label finds. */}
          <button
            type="button"
            className="secret-toggle"
            disabled={field.disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setVisible(!visible)}
          >
            <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
            <span className="sr-only">{action}</span>
          </button>
        </Tip>
      }
    />
  );
}

export function PasswordField({
  label = 'Password',
  name = 'password',
  fresh = false,
  required = true,
  hint,
  value,
  onChange,
  disabled,
}: {
  label?: string;
  name?: string;
  fresh?: boolean;
  required?: boolean;
  hint?: string;
  value?: string;
  onChange?: InputHTMLAttributes<HTMLInputElement>['onChange'];
  disabled?: boolean;
}) {
  return (
    <SecretField
      label={label}
      id={name}
      name={name}
      value={value}
      onChange={onChange}
      disabled={disabled}
      autoComplete={fresh ? 'new-password' : 'current-password'}
      required={required}
      maxLength={1024}
      minLength={fresh ? 8 : undefined}
      hint={hint ?? (fresh ? 'At least 8 characters.' : undefined)}
    />
  );
}

export function AccountFields({
  invite = false,
  prefix = '',
}: {
  invite?: boolean;
  prefix?: string;
}) {
  return (
    <>
      {!invite && (
        <Field
          id={prefix + 'email'}
          name="email"
          label="Email"
          type="email"
          autoComplete="username"
          maxLength={254}
          required
        />
      )}
      <Field
        id={prefix + 'display_name'}
        name="display_name"
        label="Display name (optional)"
        autoComplete="name"
        maxLength={128}
      />
      <Field
        id={prefix + 'username'}
        name="username"
        label="Username (optional)"
        autoComplete={invite ? 'username' : 'off'}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        maxLength={64}
      />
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

export function VerificationField({
  recovery = false,
  focusOnMount = false,
}: {
  recovery?: boolean;
  focusOnMount?: boolean;
}) {
  return recovery ? (
    <Field
      label="Recovery code"
      name="recovery_code"
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      required
      focusOnMount={focusOnMount}
    />
  ) : (
    <Field
      label="Authenticator code"
      name="totp_code"
      inputMode="numeric"
      autoComplete="one-time-code"
      pattern="[0-9]{6}"
      maxLength={6}
      required
      focusOnMount={focusOnMount}
    />
  );
}

export function ActionError({ error }: { error: Error | null }) {
  return (
    error && (
      <p role="alert" className="inline-error">
        {error.message}
      </p>
    )
  );
}

export function SubmitButton({
  pending,
  children,
  disabled = false,
}: {
  pending: boolean;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button type="submit" className="primary-button" disabled={pending || disabled}>
      {pending ? 'Working…' : children}
    </button>
  );
}
