import { useEffect, useReducer, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from '@/components/icons';
import { SunMark } from '@/components/brand/Wordmark';
import { LoginSchema, RegisterSchema } from '@/api/auth';
import { getServerErrorMessage } from '@/lib/apiError';
import { cn } from '@/lib/utils';
import { introDelay } from '@/lib/motion';
import GoogleSignInButton from './GoogleSignInButton';
import { prefetchGoogleAuth } from './googleAuth';
import { AUTH_DIALOG_EVENT, SESSION_EXPIRED_EVENT } from './authEvents';
import { useAuth } from './useAuth';

type Step = 'email' | 'login' | 'register';

type DialogState =
  | { status: 'closed' }
  | { status: 'open'; reason: 'auth' | 'expired'; step: Step; fieldError: string | null };

type DialogAction =
  | { type: 'open'; reason: 'auth' | 'expired' }
  | { type: 'close' }
  | { type: 'set_step'; step: Step }
  | { type: 'set_field_error'; error: string | null };

const CLOSED_DIALOG: DialogState = { status: 'closed' };

function authDialogReducer(state: DialogState, action: DialogAction): DialogState {
  switch (action.type) {
    case 'open':
      return { status: 'open', reason: action.reason, step: 'email', fieldError: null };
    case 'close':
      return CLOSED_DIALOG;
    case 'set_step':
      return state.status === 'open' ? { ...state, step: action.step, fieldError: null } : state;
    case 'set_field_error':
      return state.status === 'open' ? { ...state, fieldError: action.error } : state;
  }
}

const fieldClass =
  'h-10 w-full rounded-lg border border-[var(--ws-line)] bg-transparent px-3.5 text-base sm:text-[14px] text-[var(--ws-ink)] placeholder:text-[var(--ws-ink-faint)] outline-none focus:border-[var(--ws-accent)] focus:ring-2 focus:ring-[var(--ws-accent-wash)]';

const LooksLikeEmail = LoginSchema.shape.email;

function getActiveElement(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

function restoreFocus(target: HTMLElement | null, e: Event): void {
  // After a successful login the page that opened the card is gone, so there is nothing to return to
  if (target?.isConnected) {
    e.preventDefault();
    target.focus();
  }
}

function getServerError(
  step: Step,
  errors: { registerError: unknown; loginError: unknown; googleLoginError: unknown },
): unknown {
  if (step === 'register') return errors.registerError ?? errors.loginError;
  if (step === 'login') return errors.loginError;
  return errors.googleLoginError;
}

function getSubmitLabel(step: Step, isLoggingIn: boolean, isRegistering: boolean): string {
  if (step === 'register') {
    return isRegistering || isLoggingIn ? 'Creating account…' : 'Create account';
  }
  return isLoggingIn ? 'Logging in…' : 'Log in';
}

function getErrorMessage(step: Step, fieldError: string | null, serverError: unknown): string | null {
  if (fieldError) return fieldError;
  if (!serverError) return null;
  const serverMessage = getServerErrorMessage(serverError);
  if (serverMessage) return serverMessage;
  return step === 'register'
    ? 'Couldn’t create the account. The email may already be in use.'
    : 'That email and password don’t match.';
}

function validateCredentials(step: Step, email: string, name: string, password: string): string | null {
  const credentials = { email, password };
  const parsed =
    step === 'register'
      ? RegisterSchema.safeParse({ ...credentials, name })
      : LoginSchema.safeParse(credentials);
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? 'Check your details');
}

function getHeaderTitle(step: Step, expired: boolean): string {
  if (expired) return 'Log in to continue';
  if (step === 'login') return 'Log in';
  if (step === 'register') return 'Create your account';
  return 'Log in or sign up';
}

function AuthHeader({ step, expired }: Readonly<{ step: Step; expired: boolean }>) {
  return (
    <div className="flex flex-col items-center text-center">
      <span className="ui-in-pop flex items-center" style={introDelay(60)} aria-hidden>
        <SunMark size={36} />
      </span>
      <DialogPrimitive.Title className="ui-in-up mt-5 text-[17px] font-semibold leading-snug" style={introDelay(110)}>
        {getHeaderTitle(step, expired)}
      </DialogPrimitive.Title>
      {expired && (
        <DialogPrimitive.Description className="ui-in-up mt-1.5 text-[14px] text-[var(--ws-ink-soft)]" style={introDelay(150)}>
          Your session expired. Your research is saved.
        </DialogPrimitive.Description>
      )}
    </div>
  );
}

interface EmailStepProps {
  email: string;
  emailValid: boolean;
  busy: boolean;
  onEmailChange: (value: string) => void;
  onContinue: () => void;
  onCreateAccount: () => void;
  onGoogleLogin: (credential: string) => Promise<unknown>;
  onSuccess: () => void;
}

function EmailStep({
  email,
  emailValid,
  busy,
  onEmailChange,
  onContinue,
  onCreateAccount,
  onGoogleLogin,
  onSuccess,
}: Readonly<EmailStepProps>) {
  const emailRef = useRef<HTMLInputElement>(null);

  const handleContinue = (e: React.FormEvent) => {
    e.preventDefault();
    if (!emailValid) return;
    onContinue();
  };

  const handleCreateAccount = () => {
    if (!emailValid) {
      emailRef.current?.focus();
    }
    onCreateAccount();
  };

  const handleGoogleCredential = async (credential: string) => {
    try {
      await onGoogleLogin(credential);
      onSuccess();
    } catch {
      // Shown below from the mutation's error
    }
  };

  return (
    <>
      <GoogleSignInButton
        text="continue_with"
        divider="after"
        disabled={busy}
        onCredential={handleGoogleCredential}
      />
      <form onSubmit={handleContinue} className="flex flex-col gap-2.5">
        <label htmlFor="auth-email" className="sr-only">Email</label>
        <input
          id="auth-email"
          ref={emailRef}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => onEmailChange(e.target.value)}
          placeholder="Enter your email"
          className={fieldClass}
        />
        <button
          type="submit"
          disabled={!emailValid}
          className={cn(
            'ui-press h-10 rounded-lg text-[14px] font-semibold',
            emailValid
              ? 'glass-accent bg-[var(--ws-accent)] text-[var(--ws-on-accent)] hover:brightness-110 cursor-pointer'
              : 'bg-[var(--ws-card-hover)] text-[var(--ws-ink-faint)] cursor-not-allowed'
          )}
        >
          Continue with email
        </button>
        <p className="pt-1 text-center text-[13px] text-[var(--ws-ink-soft)]">
          New to Dusk?{' '}
          <button
            type="button"
            onClick={handleCreateAccount}
            className="font-medium text-[var(--ws-accent-ink)] hover:underline cursor-pointer"
          >
            Create an account
          </button>
        </p>
      </form>
    </>
  );
}

interface PasswordStepProps {
  step: 'login' | 'register';
  email: string;
  name: string;
  password: string;
  busy: boolean;
  submitLabel: string;
  onChangeEmail: () => void;
  onNameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSwitchStep: (next: 'login' | 'register') => void;
  onSubmit: (e: React.FormEvent) => void;
}

function PasswordStep({
  step,
  email,
  name,
  password,
  busy,
  submitLabel,
  onChangeEmail,
  onNameChange,
  onPasswordChange,
  onSwitchStep,
  onSubmit,
}: Readonly<PasswordStepProps>) {
  const nameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (step === 'register') nameRef.current?.focus();
    else passwordRef.current?.focus();
  }, [step]);

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2.5">
      <div
        role="tablist"
        aria-label="Authentication mode"
        className="grid grid-cols-2 gap-1 rounded-lg bg-[var(--ws-card-hover)] p-1"
      >
        <button
          type="button"
          role="tab"
          aria-selected={step === 'login'}
          onClick={() => onSwitchStep('login')}
          className={cn(
            'h-8 rounded-md text-[13px] font-medium transition-colors cursor-pointer',
            step === 'login'
              ? 'bg-[var(--ws-card)] text-[var(--ws-ink)] shadow-xs'
              : 'text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)]'
          )}
        >
          Log in
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={step === 'register'}
          onClick={() => onSwitchStep('register')}
          className={cn(
            'h-8 rounded-md text-[13px] font-medium transition-colors cursor-pointer',
            step === 'register'
              ? 'bg-[var(--ws-card)] text-[var(--ws-ink)] shadow-xs'
              : 'text-[var(--ws-ink-soft)] hover:text-[var(--ws-ink)]'
          )}
        >
          Sign up
        </button>
      </div>
      <div className="flex h-10 items-center justify-between gap-2 rounded-lg bg-[var(--ws-card-hover)] pl-3.5 pr-1.5 text-[14px]">
        <span className="truncate text-[var(--ws-ink-soft)]">{email.trim()}</span>
        <button
          type="button"
          onClick={onChangeEmail}
          className="shrink-0 rounded-lg px-2 py-1 text-[12.5px] font-medium text-[var(--ws-accent-ink)] hover:bg-[var(--ws-card)] cursor-pointer"
        >
          Change
        </button>
      </div>
      {step === 'register' && (
        <>
          <label htmlFor="auth-name" className="sr-only">Your name</label>
          <input
            id="auth-name"
            ref={nameRef}
            autoComplete="name"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder="Your name"
            className={fieldClass}
          />
        </>
      )}
      <label htmlFor="auth-password" className="sr-only">Password</label>
      <input
        id="auth-password"
        ref={passwordRef}
        type="password"
        autoComplete={step === 'register' ? 'new-password' : 'current-password'}
        value={password}
        onChange={(e) => onPasswordChange(e.target.value)}
        placeholder={step === 'register' ? 'Create a password (8+ characters)' : 'Password'}
        className={fieldClass}
      />
      <button
        type="submit"
        disabled={busy}
        className="ui-press h-10 rounded-lg glass-accent bg-[var(--ws-accent)] text-[14px] font-semibold text-[var(--ws-on-accent)] hover:brightness-110 disabled:cursor-wait disabled:opacity-70 cursor-pointer"
      >
        {submitLabel}
      </button>
      <p className="pt-1 text-center text-[13px] text-[var(--ws-ink-soft)]">
        {step === 'login' ? 'New to Dusk? ' : 'Already have an account? '}
        <button
          type="button"
          onClick={() => onSwitchStep(step === 'login' ? 'register' : 'login')}
          className="font-medium text-[var(--ws-accent-ink)] hover:underline cursor-pointer"
        >
          {step === 'login' ? 'Create an account' : 'Log in'}
        </button>
      </p>
    </form>
  );
}

/**
 * The one place to log in or sign up: a card in the bottom right corner of whatever page the person is on, which
 * leaves the page usable behind it. Google first, then email, which asks for a password to log in, or a name and
 * password to create an account.
 */
export default function AuthDialog() {
  const queryClient = useQueryClient();
  const {
    isAuthenticated,
    login,
    isLoggingIn,
    loginError,
    googleLogin,
    isGoogleLoggingIn,
    googleLoginError,
    register,
    isRegistering,
    registerError,
    resetErrors,
  } = useAuth();
  const [dialog, dispatch] = useReducer(authDialogReducer, CLOSED_DIALOG);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  // The dialog opens from an event, not a Radix Trigger, so Radix has nothing to hand focus back to on close.
  // Remember what had focus when it opened and return there instead.
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const open = dialog.status === 'open';
  const expired = dialog.status === 'open' && dialog.reason === 'expired';
  const step: Step = dialog.status === 'open' ? dialog.step : 'email';
  const fieldError = dialog.status === 'open' ? dialog.fieldError : null;

  // AuthDialog is mounted once in RootLayout: prefetch Google config + GIS script
  // while the user is signed out so the button renders immediately on modal open.
  useEffect(() => {
    if (!isAuthenticated) {
      prefetchGoogleAuth(queryClient);
    }
  }, [isAuthenticated, queryClient]);

  useEffect(() => {
    const onOpen = () => {
      returnFocusRef.current = getActiveElement();
      resetErrors?.();
      dispatch({ type: 'open', reason: 'auth' });
    };
    const onExpired = () => {
      returnFocusRef.current = getActiveElement();
      resetErrors?.();
      queryClient.removeQueries({
        predicate: (query) =>
          !(query.queryKey[0] === 'auth' && (query.queryKey[1] === 'me' || query.queryKey[1] === 'google-config')),
      });
      queryClient.setQueryData(['auth', 'me'], null);
      dispatch({ type: 'open', reason: 'expired' });
    };
    window.addEventListener(AUTH_DIALOG_EVENT, onOpen);
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => {
      window.removeEventListener(AUTH_DIALOG_EVENT, onOpen);
      window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
    };
  }, [queryClient, resetErrors]);

  // Closing starts it fresh for next time, keeping the email in case they come back to it
  const close = () => {
    resetErrors?.();
    dispatch({ type: 'close' });
    setPassword('');
  };

  const busy = isLoggingIn || isRegistering || isGoogleLoggingIn;
  const emailValid = LooksLikeEmail.safeParse(email.trim()).success;
  const serverError = getServerError(step, { registerError, loginError, googleLoginError });
  const errorMessage = getErrorMessage(step, fieldError, serverError);
  const submitLabel = getSubmitLabel(step, isLoggingIn, isRegistering);

  const handleEmailChange = (value: string) => {
    setEmail(value);
    if (fieldError) dispatch({ type: 'set_field_error', error: null });
  };

  const continueWithEmail = () => {
    resetErrors?.();
    dispatch({ type: 'set_step', step: 'login' });
  };

  const startCreateAccount = () => {
    resetErrors?.();
    if (!emailValid) {
      dispatch({ type: 'set_field_error', error: 'Enter a valid email address first' });
      return;
    }
    dispatch({ type: 'set_step', step: 'register' });
  };

  const submitPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedEmail = email.trim();
    const trimmedName = name.trim();
    const validationError = validateCredentials(step, trimmedEmail, trimmedName, password);
    if (validationError) {
      dispatch({ type: 'set_field_error', error: validationError });
      return;
    }
    dispatch({ type: 'set_field_error', error: null });
    try {
      const credentials = { email: trimmedEmail, password };
      if (step === 'register') await register({ ...credentials, name: trimmedName });
      await login(credentials);
      close();
    } catch {
      // Shown below from the mutation's error
    }
  };

  const switchStep = (next: Step) => {
    resetErrors?.();
    dispatch({ type: 'set_step', step: next });
  };

  return (
    <DialogPrimitive.Root open={open && !isAuthenticated} onOpenChange={(next) => (next ? dispatch({ type: 'open', reason: 'auth' }) : close())} modal={false}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          // The page stays usable behind the card, so clicking it doesn't close the card; the close button and Esc do
          onInteractOutside={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => {
            const target = returnFocusRef.current;
            returnFocusRef.current = null;
            restoreFocus(target, e);
          }}
          // Only an expired session needs a line under the title, to say why the card opened
          {...(expired ? {} : { 'aria-describedby': undefined })}
          className={cn(
            'font-ui fixed inset-x-4 bottom-4 z-50 mx-auto max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-[360px] overflow-y-auto rounded-3xl border border-[var(--ws-line)] glass-strong px-6 pb-6 pt-8 text-[var(--ws-ink)] outline-none sm:inset-x-auto sm:bottom-6 sm:right-6 sm:mx-0 sm:rounded-4xl sm:px-7 sm:pt-9',
            'ui-rise origin-bottom sm:origin-bottom-right'
          )}
        >
          <DialogPrimitive.Close
            aria-label="Close"
            className="ui-press absolute right-3 top-3 grid h-8 w-8 place-items-center rounded-full text-[var(--ws-ink-faint)] hover:bg-[var(--ws-card-hover)] hover:text-[var(--ws-ink)] cursor-pointer"
          >
            <X size={16} />
          </DialogPrimitive.Close>
          <AuthHeader step={step} expired={expired} />

          <div className="ui-in-up mt-6 flex flex-col" style={introDelay(200)}>
            {step === 'email' ? (
              <EmailStep
                email={email}
                emailValid={emailValid}
                busy={busy}
                onEmailChange={handleEmailChange}
                onContinue={continueWithEmail}
                onCreateAccount={startCreateAccount}
                onGoogleLogin={googleLogin}
                onSuccess={close}
              />
            ) : (
              <PasswordStep
                step={step}
                email={email}
                name={name}
                password={password}
                busy={busy}
                submitLabel={submitLabel}
                onChangeEmail={() => switchStep('email')}
                onNameChange={setName}
                onPasswordChange={setPassword}
                onSwitchStep={switchStep}
                onSubmit={submitPassword}
              />
            )}

            {errorMessage && (
              <p role="alert" className="mt-3 text-center text-[13px] text-red-500">
                {errorMessage}
              </p>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
