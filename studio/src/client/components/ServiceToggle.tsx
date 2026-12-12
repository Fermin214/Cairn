import type { ReactNode } from 'react';
import { Check } from './ui.tsx';

export function ServiceToggle({ title, label, enabled, onChange, children, actions }: {
  title: string; label: string; enabled: boolean; onChange(enabled: boolean): void; children: ReactNode; actions?: ReactNode;
}) {
  return <section className="paper-section form-stack">
    <div className="split service-head"><h2>{title}</h2><Check label={label} value={enabled} onChange={onChange} /></div>
    {enabled && children}
    {actions}
  </section>;
}
