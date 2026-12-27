'use client';
import { cn } from '@/lib/cn';
import { useI18n } from '@/lib/i18n-context';
import { X } from 'lucide-react';
import {
type ButtonHTMLAttributes,
type InputHTMLAttributes,
type KeyboardEvent as ReactKeyboardEvent,
type ReactNode,
useEffect,
useId,
useLayoutEffect,
useRef,
useState,
} from 'react';
import { createPortal } from 'react-dom';

/**
 * UI primitives.
 *
 * The visual contract follows the Tiger Trade app: soft rounded controls, a
 * single orange accent for primary actions and selection, filled pills for
 * state, and no component that animates for its own sake. Dense financial
 * surfaces read as calm only when the chrome disappears behind the data.
 */

type ButtonVariant = 'primary' | 'default' | 'ghost' | 'danger';
type ButtonSize = 'sm' | 'md' | 'icon';

export function Button({
  variant = 'default',
  size = 'md',
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return (
    <button
      {...rest}
      className={cn(
        'inline-flex items-center justify-center gap-1.5 rounded-[var(--t-radius-sm)] border font-semibold',
        'transition-[background-color,border-color,color] duration-100',
        'disabled:cursor-not-allowed disabled:opacity-45',
        size === 'sm' && 'h-[28px] px-2.5 text-[12px]',
        size === 'md' && 'h-[34px] px-3.5 text-[13px]',
        size === 'icon' && 'h-[30px] w-[30px] px-0',
        variant === 'default' && 'border-line bg-surface text-ink-secondary hover:border-line-strong hover:bg-surface-alt hover:text-ink',
        variant === 'primary' && 'border-accent bg-accent text-accent-ink hover:bg-[var(--t-accent-hover)] hover:border-[var(--t-accent-hover)]',
        variant === 'ghost' && 'border-transparent bg-transparent font-medium text-ink-muted hover:bg-surface-inset hover:text-ink',
        variant === 'danger' && 'border-danger/40 bg-transparent text-[var(--tt-red-strong)] hover:bg-[var(--tt-red-soft)]',
        className,
      )}
    >
      {children}
    </button>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  title?: string;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className,
  ariaLabel,
  disabled = false,
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  ariaLabel?: string;
  /** The choice cannot be made right now; the group stays readable. */
  disabled?: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const activeIndex = options.findIndex((opt) => opt.value === value);
  // Roving tabindex: the group is one tab stop and the arrows move inside it,
  // which is what a radiogroup is expected to do. With every option tabbable a
  // keyboard user had to tab through a whole toolbar of segments to reach the
  // next control. Arrows select as they move, the way native radios do.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    const last = options.length - 1;
    const next =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? (index === last ? 0 : index + 1)
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? (index === 0 ? last : index - 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(options[next].value);
    refs.current[next]?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      aria-disabled={disabled || undefined}
      className={cn('inline-flex max-w-full items-center overflow-x-auto rounded-[var(--t-radius-sm)] bg-surface-inset p-[3px]', disabled && 'opacity-60', className)}
    >
      {options.map((opt, i) => {
        const active = i === activeIndex;
        return (
          <button
            key={opt.value}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            tabIndex={active || (activeIndex < 0 && i === 0) ? 0 : -1}
            title={opt.title}
            onClick={() => {
              if (!disabled) onChange(opt.value);
            }}
            onKeyDown={(event) => onKeyDown(event, i)}
            className={cn(
              'rounded-[8px] font-medium transition-colors duration-100',
              // A fingertip is not a mouse pointer: on a touch screen the
              // segments grow to a height that can be hit without aiming.
              size === 'sm' ? 'h-[24px] px-2 text-[11px] [@media(pointer:coarse)]:h-[32px] [@media(pointer:coarse)]:min-w-[36px]' : 'h-[27px] px-3 text-[12px] [@media(pointer:coarse)]:h-[32px] [@media(pointer:coarse)]:min-w-[40px]',
              active ? 'bg-accent font-semibold text-accent-ink shadow-sm' : 'text-ink-muted hover:text-ink',
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn('flex flex-col gap-1', className)}>
      <span className="text-[11px] font-medium uppercase tracking-[0.06em] text-ink-muted">{label}</span>
      {children}
      {hint && !error ? <span className="text-[11px] leading-snug text-ink-faint">{hint}</span> : null}
      {error ? <span className="text-[11px] leading-snug text-[var(--t-down)]">{error}</span> : null}
    </label>
  );
}

export function TextInput({ className, invalid, ...rest }: InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }) {
  return (
    <input
      {...rest}
      className={cn(
        'h-[34px] rounded-[var(--t-radius-sm)] border bg-surface px-2.5 text-[13px] text-ink',
        'placeholder:text-ink-faint focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent/40',
        invalid ? 'border-[var(--t-down)]' : 'border-line',
        className,
      )}
    />
  );
}

export function SelectInput<T extends string>({
  value,
  onChange,
  options,
  className,
  ariaLabel,
  disabled,
}: {
  disabled?: boolean;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  className?: string;
  ariaLabel?: string;
}) {
  return (
    <select
      disabled={disabled}
      aria-label={ariaLabel}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      className={cn(
        'h-[34px] rounded-[var(--t-radius-sm)] border border-line bg-surface px-2.5 text-[13px] text-ink',
        'focus:border-accent focus:outline-none',
        className,
      )}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/**
 * Open dialogs, innermost last. Screens stack a picker on top of a form, so
 * only the last entry may react to Escape or Tab — otherwise one key press
 * closes both layers and the outer trap steals focus from the inner one.
 */
/**
 * A sentence the badge cannot hold inside itself: the upstream note behind a
 * stale price, a state reason longer than its column. Tap, click or
 * Enter/Space opens a small fixed popover beside the trigger; Escape, a press
 * outside, a scroll or a resize closes it. The trigger is a 24px box pulled
 * out of the line with negative margins, so touch devices get an honest
 * target without the row growing, and both events stop there — a note tap
 * must never follow the row's link.
 */
export function PopoverNote({ text, children }: { text: string; children: ReactNode }) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const hitRef = useRef<HTMLSpanElement | null>(null);
  const noteRef = useRef<HTMLDivElement | null>(null);
  const id = useId();

  const toggle = (event: { preventDefault: () => void; stopPropagation: () => void }) => {
    event.preventDefault();
    event.stopPropagation();
    if (pos) {
      setPos(null);
      return;
    }
    const r = hitRef.current?.getBoundingClientRect();
    if (!r) return;
    const width = Math.min(300, window.innerWidth - 16);
    setPos({ left: Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - width - 8)), top: r.bottom + 6 });
  };

  useEffect(() => {
    if (!pos) return;
    const close = () => setPos(null);
    const onDown = (event: Event) => {
      const target = event.target as Node;
      if (hitRef.current?.contains(target) || noteRef.current?.contains(target)) return;
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('touchstart', onDown, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('touchstart', onDown, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [pos]);

  // Flip above the trigger when the note would hang past the bottom edge.
  useLayoutEffect(() => {
    if (!pos || !noteRef.current) return;
    const height = noteRef.current.offsetHeight;
    const r = hitRef.current?.getBoundingClientRect();
    if (!r) return;
    if (pos.top + height > window.innerHeight - 8) {
      setPos((p) => (p ? { ...p, top: Math.max(8, r.top - height - 6) } : p));
    }
  }, [pos]);

  return (
    <span ref={hitRef} className="relative inline-flex max-w-full min-w-0">
      <span
        role="button"
        tabIndex={0}
        aria-expanded={Boolean(pos)}
        aria-describedby={pos ? id : undefined}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') toggle(event);
        }}
        className="-my-[4px] inline-flex min-h-[24px] min-w-0 cursor-pointer items-center"
      >
        {children}
      </span>
      {pos
        ? createPortal(
            <div
              ref={noteRef}
              role="tooltip"
              id={id}
              className="fixed z-[70] max-w-[300px] break-words rounded-[var(--t-radius-sm)] border border-line bg-surface px-2.5 py-2 text-[11px] leading-relaxed text-ink-muted shadow-[var(--t-shadow-pop)]"
              style={{ left: pos.left, top: pos.top }}
            >
              {text}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}

const modalStack: HTMLElement[] = [];

export function Modal({
  open,
  onClose,
  title,
  children,
  width = 460,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  width?: number;
  footer?: ReactNode;
}) {
  const id = useId();
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement | null>(null);
  // Keep the latest onClose without re-running the focus effects: the dialog
  // is mounted once per open, but parents re-render (and recreate the
  // callback) on every keystroke inside it.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Remember what had focus before the dialog opened and give it back on
  // close, so keyboard users do not land at the top of the document.
  const restoreRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      restoreRef.current?.focus();
      restoreRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const el = ref.current;
    if (!el) return;
    modalStack.push(el);
    const isTop = () => modalStack[modalStack.length - 1] === el;
    const focusables = () =>
      Array.from(
        el.querySelectorAll<HTMLElement>(
          'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      );
    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      // Focus trap: Tab wraps at both ends and never reaches the page behind
      // the modal, which aria-modal alone does not guarantee in every browser.
      const list = focusables();
      if (!list.length) {
        e.preventDefault();
        return;
      }
      const first = list[0];
      const last = list[list.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !el.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !el.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    const timer = setTimeout(() => {
      if (!isTop() || el.contains(document.activeElement)) return;
      const field = el.querySelector<HTMLElement>('input:enabled,select:enabled,textarea:enabled');
      (field ?? focusables()[0])?.focus();
    }, 30);
    return () => {
      document.removeEventListener('keydown', onKey);
      clearTimeout(timer);
      const i = modalStack.lastIndexOf(el);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, [open]);

  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div className="scrim-in fixed inset-0 z-50 flex items-start justify-center bg-[var(--t-scrim)] px-4 pt-[12vh]" onMouseDown={onClose}>
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onMouseDown={(e) => e.stopPropagation()}
        className="layer-in flex max-h-[calc(100dvh-16vh)] w-full flex-col overflow-hidden rounded-[var(--t-radius-lg)] border border-line bg-surface shadow-[var(--t-shadow-pop)]"
        style={{ maxWidth: width }}
      >
        <header className="flex h-[50px] shrink-0 items-center justify-between border-b border-line px-4">
          <h2 id={id} className="text-[15px] font-bold text-ink">
            {title}
          </h2>
          <Button variant="ghost" size="icon" onClick={onClose} aria-label={t('common.close')}>
            <X size={15} />
          </Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        {footer ? <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-surface-alt px-4 py-3">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}

/**
 * In-app confirmation for destructive actions.
 *
 * `window.confirm` is not supported by the Electron renderer (it resolves
 * without showing anything), so a native-dialog shortcut would silently
 * disable every reset/delete flow in the desktop build. This keeps one
 * confirm path that behaves identically on web and desktop.
 */
interface ConfirmDialogProps {
  open: boolean;
  title: ReactNode;
  body?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  // Mounted only while open, so the next confirmation never inherits the
  // previous one's "already confirmed" state.
  if (!props.open) return null;
  return <ConfirmDialogBody {...props} />;
}

/** A confirmation is the most consequential tap on the page: a fingertip gets 36px. */
const TOUCH_FOOTER = '[@media(pointer:coarse)]:h-[36px] [@media(pointer:coarse)]:px-4';

function ConfirmDialogBody({ title, body, confirmLabel, cancelLabel, onConfirm, onClose }: ConfirmDialogProps) {
  // Two taps on a touch screen must not confirm twice: the ref stops the
  // second one synchronously, before React has re-rendered the button.
  const [pending, setPending] = useState(false);
  const fired = useRef(false);
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      width={400}
      footer={
        <>
          <Button size="sm" className={TOUCH_FOOTER} onClick={onClose} disabled={pending}>{cancelLabel}</Button>
          <Button
            size="sm"
            variant="danger"
            className={TOUCH_FOOTER}
            disabled={pending}
            onClick={() => {
              if (fired.current) return;
              fired.current = true;
              setPending(true);
              onConfirm();
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {body ? <p className="text-[12.5px] leading-relaxed text-ink-secondary">{body}</p> : null}
    </Modal>
  );
}

export function EmptyState({ title, body, action }: { title: ReactNode; body?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <p className="text-[13px] font-medium text-ink-secondary">{title}</p>
      {body ? <p className="max-w-[46ch] text-[12px] leading-relaxed text-ink-muted">{body}</p> : null}
      {action ? <div className="pt-1">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ title, body, onRetry }: { title: ReactNode; body?: ReactNode; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col items-start gap-1.5 rounded-[var(--t-radius-sm)] border border-[var(--t-down)]/30 bg-[var(--t-down-soft)] px-3 py-2">
      <p className="text-[12px] font-semibold text-[var(--t-down-strong)]">{title}</p>
      {body ? <p className="text-[11px] leading-relaxed text-ink-secondary">{body}</p> : null}
      {onRetry ? (
        <Button size="sm" variant="default" onClick={onRetry}>
          {t('common.retry')}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * First-paint placeholder that mirrors the shape of the content loading
 * underneath (vc43 polish): a bare spinner in a tall block reads as a hang,
 * while a shaped shimmer reads as progress. Static bars under reduced motion.
 */
export function Skeleton({ rows = 3, className }: { rows?: number; className?: string }) {
  const widths = ['92%', '64%', '78%', '52%', '86%', '70%'];
  return (
    <div data-skeleton role="status" aria-busy="true" className={cn('flex flex-col gap-2.5 px-3 py-3', className)}>
      {Array.from({ length: rows }).map((_, k) => (
        <span key={k} className="sk-shimmer block h-3 rounded-[3px]" style={{ width: widths[k % widths.length] }} />
      ))}
    </div>
  );
}

export function SkeletonGrid({ tiles = 8, className }: { tiles?: number; className?: string }) {
  return (
    <div data-skeleton role="status" aria-busy="true" className={cn('grid grid-cols-4 gap-1 p-3', className)}>
      {Array.from({ length: tiles }).map((_, k) => (
        <span key={k} className="sk-shimmer block rounded-[3px]" style={{ height: k === 0 ? 56 : k < 3 ? 40 : 30 }} />
      ))}
    </div>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2 text-[12px] text-ink-muted">
      <span
        aria-hidden
        className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-line-strong border-t-accent"
        style={{ animationDuration: '900ms' }}
      />
      {label}
    </span>
  );
}

export function SectionHeader({
  title,
  subtitle,
  right,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  right?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-end justify-between gap-4 pb-2', className)}>
      <div className="min-w-0">
        <h2 className="section-title truncate">{title}</h2>
        {subtitle ? <p className="mt-0.5 truncate text-[11px] text-ink-muted">{subtitle}</p> : null}
      </div>
      {right ? <div className="flex shrink-0 items-center gap-2">{right}</div> : null}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-[5px] border border-line bg-surface px-1.5 py-[2px] font-mono text-[10px] leading-none text-ink-muted">
      {children}
    </kbd>
  );
}

export function StatusDot({ tone, pulse, title }: { tone: 'up' | 'down' | 'flat' | 'accent' | 'warn'; pulse?: boolean; title?: string }) {
  const color =
    tone === 'up'
      ? 'var(--t-up)'
      : tone === 'down'
        ? 'var(--t-down)'
        : tone === 'accent'
          ? 'var(--t-accent)'
          : tone === 'warn'
            ? 'var(--t-warn)'
            : 'var(--t-flat)';
  return (
    <span
      title={title}
      className={cn('led', pulse && 'pulse-dot')}
      style={{ background: color, boxShadow: `0 0 0 1px color-mix(in oklab, ${color} 30%, transparent)` }}
    />
  );
}

/** Small informational tooltip: native title is enough and never steals focus. */
export function Hint({ text, children }: { text: string; children: ReactNode }) {
  return (
    <span title={text} className="cursor-help underline decoration-dotted decoration-line-strong underline-offset-2">
      {children}
    </span>
  );
}
