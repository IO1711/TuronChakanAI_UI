import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy, X } from 'lucide-react';

export async function api(path, options) {
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'The local app could not complete the request.'), { status: response.status });
  return result;
}

export function IconButton({ icon: Icon, label, className = '', ...props }) {
  return (
    <button type="button" className={'icon-button ' + className} title={label} aria-label={label} {...props}>
      <Icon size={17} aria-hidden="true" />
    </button>
  );
}

export function CopyButton({ text, label = 'Copy', className = '' }) {
  const [status, setStatus] = useState('');
  const timer = useRef();
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('Copied');
    } catch {
      setStatus('Copy unavailable');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus(''), 2000);
  }

  return <IconButton icon={status === 'Copied' ? Check : Copy} label={status || label} onClick={copy} className={className} />;
}

export function Dialog({ title, children, close, drawer = false }) {
  const ref = useRef(null);
  const titleId = useId();

  useEffect(() => {
    ref.current.showModal();
  }, []);

  return (
    <dialog
      className={drawer ? 'dialog drawer' : 'dialog'}
      ref={ref}
      aria-labelledby={titleId}
      onCancel={close}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}
    >
      <div className="dialog-body">
        <header className="dialog-title">
          <h2 id={titleId}>{title}</h2>
          <IconButton icon={X} label="Close" onClick={close} />
        </header>
        {children}
      </div>
    </dialog>
  );
}
